#!/usr/bin/env node
/**
 * codex-kb-recall.mjs — Codex UserPromptSubmit notebook recall.
 *
 * One `coldstart recall` call (hooks/recall-run.mjs → src/retrieve/recall.ts, the same core as Claude's
 * kb-recall.mjs: retrieval-engine notes + files, decision matrix) with the USER'S PROMPT, injected as a POINTER
 * page: title + gist + freshness per note, never a full body (the implant tier died 2026-07-06 — a wrong implant
 * demotes the right notes; a wrong pointer costs a glance).
 *
 * Injected notes are framed as DATA, NOT INSTRUCTIONS — committed notes
 * arriving via PRs are a prompt-injection surface; the framing line is the
 * cheap mitigation.
 *
 * MANUAL CAPTURE ON-DEMAND (2026-08-06): Codex's `/capture-notes` skill has no
 * way to pass its own real session id into `kb-elicit.mjs --manual` the way
 * Claude's `!`-expansion does — the skill body used to just ask the agent to
 * run the command itself, blind to which session it's in. But THIS hook
 * receives a real `input.session_id` on every prompt. So: when the submitted
 * prompt IS the capture skill (its body carries a stable sentinel,
 * CAPTURE_SENTINEL), run `--manual --session <real sid>` right here and inject
 * its output — deterministic, no LLM has to type a correct `--session <id>`.
 * The skill body keeps "run this in the terminal" as a fallback for when this
 * hook is disabled or fails. See hooks/capture-sentinel.mjs.
 *
 * Self-contained + fail-open: ANY error → exit 0 with no stdout → nothing
 * injected, the prompt proceeds untouched.
 */

// MUST stay the first import: it only covers regexes created after it.
import "./regex-engine.mjs";
import { exitAfterFlush } from "./exit-after-flush.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { findNudgeStatePath } from "./nudge-state-path.mjs";
// Strip host telemetry wrappers before the query is built — see recall-query.mjs.
import { recallQuery } from "./recall-query.mjs";
import { CAPTURE_SENTINEL } from "./capture-sentinel.mjs";
// Per-session dedup shared with the other recall hooks — see recall-seen.mjs.
// Reset on compaction comes from recall-compact.mjs (the host's compaction hook).
import { readSeen, writeSeen } from "./recall-seen.mjs";
// Prompt-time recall (notes + files, one engine, decision matrix): shared by all three hosts.
import { runRecall, recallBlock } from "./recall-run.mjs";
import { resetEditTrack } from "./cochange-nudge.mjs";
import { hookRepoRoot } from "./elicit-core.mjs";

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
    const root = hookRepoRoot(String(input.cwd || process.cwd() || ""));
    setLogRoot(root);

    const sid = String(input.session_id || "").replace(/[^\w-]/g, "");
    // A new user message ends the previous task, so the co-change nudge's edit
    // list starts empty. This is the ONLY reset: without it a stale edit set
    // outlives its task and surfaces suggestions during an unrelated question.
    // Fires before any early return below — recall hits must not gate it.
    resetEditTrack(sid);
    if (!root) process.exit(0); // not in a repo: nothing to recall (a pending capture waits, keyed by sid)


    // The submitted prompt IS /capture-notes (its skill body carries this
    // sentinel) → run the on-demand capture ourselves with the real session id
    // this hook already has, instead of leaving the agent to guess one.
    let manual = "";
    if (sid && String(input.prompt || "").includes(CAPTURE_SENTINEL)) {
      try {
        const elicit = fileURLToPath(new URL("./kb-elicit.mjs", import.meta.url));
        manual = execFileSync("node", [elicit, "--manual", "--session", sid, "--root", root], {
          encoding: "utf8",
          timeout: 8000,
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        }).trim();
        if (manual) log(`MANUAL-INJECT session=${sid} bytes=${manual.length}`);
      } catch (e) {
        log(`manual-capture-inject failed: ${String(e).split("\n")[0]}`);
      }
    }

    // Below this point, every early exit falls back to delivering the manual
    // capture alone (if we have one) instead of exiting silently — a recall
    // miss must never swallow an explicit /capture-notes.
    const deliverManualOnlyAndExit = (why) => {
      if (!manual) process.exit(0);
      log(`INJECT bytes=${manual.length} (manual only, ${why})`);
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: manual },
      }));
      exitAfterFlush();
    };

    const prompt = recallQuery(input.prompt, MAX_QUERY_CHARS);
    if (!prompt) return deliverManualOnlyAndExit("empty query");

    const seen = readSeen(sid, root, log);
    // One recall call (hooks/recall-run.mjs → src/retrieve/recall.ts), the same core as Claude's hook. The transcript
    // (the rollout, parsed by hooks/session-facts.mjs) gives per-note facts and the previous exchange.
    const r = await runRecall({ cli: CLI, root, host: "codex", session: sid, prompt, transcriptPath: input.transcript_path || undefined, seen: seen.ids, memory: seen.recall, compactedAt: seen.since, log });
    // Record what this page hands over before the size guards can trim it.
    // The matrix's memory (prompt count, recent key terms, hinted ids) advances on every prompt, shown or not.
    if (r) writeSeen(sid, [...seen.ids, ...r.noteIds], seen.since, r.memory);
    let block = r ? recallBlock({ ...r, root }) : "";
    if (!block) return deliverManualOnlyAndExit("no recall hits");

    // An explicit /capture-notes rides FIRST — it's what the user asked for
    // this turn. If the combination would spill past the host's payload cap,
    // recall yields — the capture checklist must arrive whole.
    if (manual) block = manual.length + block.length > 9500 ? manual : `${manual}\n\n---\n\n${block}`;

    // Arm the PostToolUse nudge detectors (nudge-handler.mjs gates its spiral
    // detectors on seen_find so it never nags sessions that don't use coldstart).
    // An injected session IS coldstart-aware even if it never runs `find` — the
    // implanted note may hand it the files directly, and exactly those sessions
    // grep-spiral unguarded otherwise. Path/shape must match the handler's state
    // file: literal /tmp + main-agent key = session_id.
    try {
      if (sid && /^[\w-]+$/.test(sid)) {
        const sf = findNudgeStatePath(sid);
        let st = {};
        try { st = JSON.parse(readFileSync(sf, "utf8")); } catch { /* fresh */ }
        st.seen_find = true;
        writeFileSync(sf, JSON.stringify(st));
      }
    } catch { /* fail-open: arming is best-effort */ }

    log(`INJECT bytes=${block.length}`);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: block },
    }));
  } catch (e) {
    log(`handler ${e?.stack || e}`); // fail-open
  }
  exitAfterFlush();
})();
