#!/usr/bin/env node
/**
 * cursor-kb-recall.mjs — Cursor beforeSubmitPrompt notebook recall.
 *
 * One `coldstart recall` call (hooks/recall-run.mjs → src/retrieve/recall.ts, the same core as Claude's
 * kb-recall.mjs: retrieval engine notes + files, decision matrix) with the USER'S PROMPT, injected as a POINTER page (title + gist + freshness per hit, never a full body).
 * Identical policy to codex-kb-recall.mjs — see it for the rationale (pointer
 * tier, notes-as-DATA framing).
 *
 * Cursor specifics:
 *   - beforeSubmitPrompt supplies `prompt` and `workspace_roots` (NO `cwd`), so
 *     root is workspace_roots[0].
 *   - IMPORTANT: Cursor's docs say beforeSubmitPrompt only returns
 *     `continue`/`user_message`, but empirically it HONORS a top-level
 *     `additional_context` (proven by round-tripping a nonce). That is the
 *     injection channel used here. If a future Cursor build stops honoring it,
 *     recall silently no-ops (fail-open) — nav + capture are unaffected.
 *
 * MANUAL CAPTURE ON-DEMAND (2026-08-06): Cursor's `/capture-notes` command has
 * no `!`-expansion (unlike Claude), so it can't pass its own real session id to
 * `kb-elicit.mjs --manual` the way Claude does — the command body used to just
 * ask the agent to run the command itself, blind to which session it's in. But
 * THIS hook receives a real `input.session_id` on every prompt. So: when the
 * submitted prompt IS the capture command (its body carries a stable sentinel,
 * CAPTURE_SENTINEL), run `--manual --session <real sid>` right here and inject
 * its output the same way a pending automatic fire is injected — deterministic,
 * no LLM has to type a correct `--session <id>`. The command body keeps "run
 * this in the terminal" as a fallback for when this hook is disabled/fails.
 *
 * Self-contained + fail-open: ANY error → exit 0, no stdout → nothing injected.
 */

// MUST stay the first import: it only covers regexes created after it.
import "./regex-engine.mjs";
import { exitAfterFlush } from "./exit-after-flush.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { cursorRoot } from "./cursor-input.mjs";
import { findNudgeStatePath } from "./nudge-state-path.mjs";
// Pending-capture delivery (v5 trigger): a descent/cap fire at a previous
// stop wrote its worklist payload to a pending file instead of blocking; it
// rides this same next-prompt channel — capture first, then the user's request.
import { takePendingCapture, hookRepoRoot } from "./elicit-core.mjs";
// Strip host telemetry wrappers before the query is built — see recall-query.mjs.
import { recallQuery } from "./recall-query.mjs";
import { CAPTURE_SENTINEL } from "./capture-sentinel.mjs";
// Per-session dedup shared with the other recall hooks — see recall-seen.mjs.
// Reset on compaction comes from recall-compact.mjs (the host's compaction hook).
import { readSeen, writeSeen } from "./recall-seen.mjs";
// Prompt-time recall (notes + files, one engine, decision matrix): shared by all three hosts.
import { runRecall, recallBlock } from "./recall-run.mjs";
import { resetEditTrack } from "./cochange-nudge.mjs";

// hooks/ sits beside dist/ in both the repo and the published package.
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const MAX_QUERY_CHARS = 20000; // the engine cuts the note query itself; files reduce the whole prompt to ≤ 40 terms

let LOG_FILE = join(tmpdir(), "coldstart-kb-hook.log");
function setLogRoot(root) { if (root) LOG_FILE = join(root, ".coldstart", "kb-hook.log"); }
function log(msg) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] recall: ${msg}\n`); } catch { /* never fail logging */ }
}

function readStdin() {
  return new Promise((res) => {
    let data = "";
    let settled = false;
    const done = () => { if (!settled) { settled = true; res(data); } };
    try {
      if (process.stdin.isTTY) return done();
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => (data += c));
      process.stdin.on("end", done);
      process.stdin.on("error", done);
      setTimeout(done, 2000).unref?.();
    } catch { done(); }
  });
}

process.on("uncaughtException", (e) => { log(`uncaught ${e?.stack || e}`); process.exit(0); });
process.on("unhandledRejection", (e) => { log(`unhandled ${e?.stack || e}`); process.exit(0); });

(async () => {
  let input = {};
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) input = JSON.parse(raw);
  } catch (e) { log(`bad stdin ${e}`); }

  try {
    // Only a real coldstart repo (hookRepoRoot, elicit-core.mjs): a cwd that drifted
    // into e.g. ~/.claude/…/memory must neither miss the repo nor be treated as one.
    const root = hookRepoRoot(String(cursorRoot(input) || process.cwd() || ""));
    setLogRoot(root);

    const sid = String(input.session_id || "").replace(/[^\w-]/g, "");
    // A new user message ends the previous task, so the co-change nudge's edit
    // list starts empty. This is the ONLY reset: without it a stale edit set
    // outlives its task and surfaces suggestions during an unrelated question.
    // Fires before any early return below — recall hits must not gate it.
    resetEditTrack(sid);
    if (!root) process.exit(0); // not in a repo: nothing to recall (a pending capture waits, keyed by sid)


    // A pending capture (non-blocking fire at a previous stop) is delivered
    // regardless of recall hits — it must not depend on the notebook existing
    // (the first capture is what creates it).
    let pending = takePendingCapture(sid);

    // The submitted prompt IS /capture-notes (its command body carries this
    // sentinel) → run the on-demand capture ourselves with the real session id
    // this hook already has, instead of leaving the agent to guess one. See
    // the file header and hooks/capture-sentinel.mjs.
    if (sid && String(input.prompt || "").includes(CAPTURE_SENTINEL)) {
      try {
        const elicit = fileURLToPath(new URL("./kb-elicit.mjs", import.meta.url));
        const manual = execFileSync("node", [elicit, "--manual", "--session", sid, "--root", root], {
          encoding: "utf8",
          timeout: 8000,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        });
        if (manual.trim()) {
          pending = pending ? `${manual.trim()}\n\n---\n\n${pending}` : manual.trim();
          log(`MANUAL-INJECT session=${sid} bytes=${manual.length}`);
        }
      } catch (e) {
        log(`manual-capture-inject failed: ${String(e).split("\n")[0]}`);
      }
    }

    const prompt = recallQuery(input.prompt, MAX_QUERY_CHARS);

    const seen = readSeen(sid, root, log);

    // One recall call (hooks/recall-run.mjs → src/retrieve/recall.ts), the same core as Claude's hook. The transcript
    // (the agent transcript, parsed by hooks/session-facts.mjs) gives per-note facts and the previous exchange.
    const r = prompt ? await runRecall({ cli: CLI, root, host: "cursor", session: sid, prompt, transcriptPath: input.transcript_path || undefined, seen: seen.ids, memory: seen.recall, compactedAt: seen.since, log }) : null;
    // Record what this page hands over before the size guards can trim it.
    // The matrix's memory (prompt count, recent key terms, hinted ids) advances on every prompt, shown or not.
    if (r) writeSeen(sid, [...seen.ids, ...r.noteIds], seen.since, r.memory);
    let block = r ? recallBlock({ ...r, root }) : "";
    if (!block && !pending) {
      log(`no hits (promptChars=${prompt.length})`);
      process.exit(0);
    }

    // Pending capture rides FIRST (capture, then the user's request). If the
    // combination would spill past the host's hook cap, recall yields — the
    // capture worklist must arrive whole.
    if (pending) {
      block = pending.length + block.length > 9500 || !block
        ? pending
        : `${pending}\n\n---\n\n${block}`;
    }
    if (!block) process.exit(0);

    // Arm the postToolUse nudge detectors (they gate their spiral detectors on
    // seen_find so they never nag sessions that don't use coldstart). An injected
    // session IS coldstart-aware even if it never runs `find`. State file path must
    // match the nudge handler: literal /tmp + main-agent key = session_id.
    try {
      const sid = String(input.session_id || "");
      if (sid && /^[\w-]+$/.test(sid)) {
        const sf = findNudgeStatePath(sid);
        let st = {};
        try { st = JSON.parse(readFileSync(sf, "utf8")); } catch { /* fresh */ }
        st.seen_find = true;
        writeFileSync(sf, JSON.stringify(st));
      }
    } catch { /* fail-open: arming is best-effort */ }

    log(`INJECT bytes=${block.length}`);
    process.stdout.write(JSON.stringify({ additional_context: block }));
  } catch (e) {
    log(`handler ${e?.stack || e}`); // fail-open
  }
  exitAfterFlush();
})();
