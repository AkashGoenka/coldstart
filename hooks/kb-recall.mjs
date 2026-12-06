#!/usr/bin/env node
/**
 * kb-recall.mjs — Claude Code UserPromptSubmit hook: prompt-time recall.
 *
 * Delivers any pending capture FIRST, then one `coldstart recall` call (hooks/recall-run.mjs →
 * src/retrieve/recall.ts): the retrieval engine ranks notes (EmbeddingGemma on prompt + previous exchange, BM25
 * fallback) and files (embedder installed only), session facts from the transcript feed the decision matrix, and
 * the notes it shows arrive as a POINTER page (title + gist + freshness + openable path, never a full body). Same
 * core on Codex and Cursor; every host passes its transcript (facts + previous exchange).
 *
 * Injected notes are framed as DATA, NOT INSTRUCTIONS — committed notes arriving via PRs are a prompt-injection
 * surface; the framing line is the cheap mitigation.
 *
 * Self-contained + fail-open: ANY error → exit 0 with no stdout → nothing injected, the prompt proceeds untouched.
 */

// MUST stay the first import: it only covers regexes created after it.
import "./regex-engine.mjs";
import { exitAfterFlush } from "./exit-after-flush.mjs";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { findNudgeStatePath } from "./nudge-state-path.mjs";

// Pending-capture delivery (v5 trigger): a descent fire at the previous
// Stop wrote its worklist payload to a pending file instead of blocking the
// stop. It rides the SAME next-prompt channel as recall — capture first, then
// the user's request. Consumed (deleted) on delivery; stale pendings (>24h,
// e.g. a session resumed days later) are dropped.
import { takePendingCapture, hookRepoRoot } from "./elicit-core.mjs";
// The host wraps the user's words in editor/subagent telemetry; that text is
// file-rich and hijacks the path-name override in kb search. Strip it BEFORE
// truncating, or a long <ide_selection> eats the whole query budget.
import { recallQuery } from "./recall-query.mjs";
// Per-session dedup: don't re-show a note this session already got, and forget
// what was shown once the context is compacted (recall-compact.mjs). See recall-seen.mjs.
import { readSeen, writeSeen } from "./recall-seen.mjs";
import { resetEditTrack } from "./cochange-nudge.mjs";
// Prompt-time recall (notes + files, one engine, decision matrix): shared by all three hosts.
import { runRecall, recallBlock } from "./recall-run.mjs";
import { yieldToCursor } from "./host-guard.mjs";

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
    // TEMP 2026-11-29: verify which fields Cursor sends a Claude-wired hook (remove once host-guard is confirmed live)
    log(`input keys=${Object.keys(input).sort().join(",")}`);
    // Cursor also runs .claude/settings.json hooks: its own cursor-kb-recall.mjs handles this prompt (host-guard.mjs)
    if (yieldToCursor(input, "cursor-kb-recall.mjs")) { log("SKIP cursor-runs-its-own-recall"); process.exit(0); }

    const sid = String(input.session_id || "").replace(/[^\w-]/g, "");
    // A new user message ends the previous task, so the co-change nudge's edit
    // list starts empty. This is the ONLY reset: without it a stale edit set
    // outlives its task and surfaces suggestions during an unrelated question.
    // Fires before any early return below — recall hits must not gate it.
    resetEditTrack(sid);
    if (!root) process.exit(0); // not in a repo: nothing to recall (a pending capture waits, keyed by sid)


    // A pending capture (non-blocking fire at the previous Stop) is delivered
    // regardless of recall hits — it must not depend on the notebook existing
    // (the first capture is what creates it).
    const pending = takePendingCapture(sid);

    const prompt = recallQuery(input.prompt, MAX_QUERY_CHARS);
    const seen = readSeen(sid, root, log);
    const r = prompt
      ? await runRecall({ cli: CLI, root, host: "claude", session: sid, prompt, transcriptPath: input.transcript_path, seen: seen.ids, memory: seen.recall, compactedAt: seen.since, log })
      : null;
    // Record what this page hands over BEFORE the size guards can trim it — a note the agent was shown is seen.
    // The matrix's memory (prompt count, recent key terms, hinted ids) advances on every prompt, shown or not.
    if (r) writeSeen(sid, [...seen.ids, ...r.noteIds], seen.since, r.memory);
    let block = r ? recallBlock({ ...r, root }) : "";
    if (!block && !pending) {
      log(`no hits (promptChars=${prompt.length})`);
      process.exit(0);
    }

    // Pending capture rides FIRST (capture, then the user's request). If the
    // combination would spill past the host's 10KB hook cap, recall yields —
    // the capture worklist must arrive whole.
    if (pending) {
      block = pending.length + block.length > 9500 || !block
        ? pending
        : `${pending}\n\n---\n\n${block}`;
    }
    if (!block) process.exit(0);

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

    log(`INJECT bytes=${block.length} pending=${pending ? "yes" : "no"}`);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: block },
    }));
  } catch (e) {
    log(`handler ${e?.stack || e}`); // fail-open
  }
  exitAfterFlush();
})();
