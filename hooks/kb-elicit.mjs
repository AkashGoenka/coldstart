#!/usr/bin/env node
/**
 * kb-elicit.mjs — Stop + SubagentStop hook. Notebook capture, trigger-timed.
 *
 * v5 (2026-07-17): the always-fire gate is gone. Every Stop updates per-file
 * EVIDENCE RECORDS (hooks/evidence.mjs — edit/read/gs tiers; mentions and
 * .coldstartignore'd files never count) and advances the TRIGGER state machine
 * (hooks/trigger.mjs — score/arm, fire on descent, cap, .git HEAD
 * drift). Most stops exit silently. When the trigger fires:
 *
 *   descent → NON-BLOCKING: the capture payload is written to a pending
 *     file; kb-recall.mjs (UserPromptSubmit) delivers it with the user's next
 *     prompt. The stop itself is never blocked — no more answer-then-homework
 *     agitation (upstream #76721 sidestepped).
 *   cap / head-drift → BLOCKING Stop (backlog rescue / commit boundary): the
 *     payload rides the classic block decision.
 *   SubagentStop → BLOCKING as before (a subagent has no next prompt); the
 *     restate-deliverable tail prevents the #61 return-value hijack.
 *
 * The payload (hooks/capture-payload.mjs) is the finalized v5 checklist:
 * worklist + decide-time rules only; spec formats live behind `kb write`.
 * Worklists annotate per file: evidence tier, existing-note state (from
 * `kb status --json`), and "no consumers in import graph" (from `coldstart
 * consumers --json`, fail-open — surfacing the graph's blind spot so agents
 * know when an observed usage fact is worth recording).
 *
 * Hooks never author or parse markdown — all note facts come from `coldstart
 * kb`. Self-contained + fail-open: ANY error → exit 0 → the stop is allowed.
 */

// MUST stay the first import: it only covers regexes created after it.
import "./regex-engine.mjs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, writeFileSync, appendFileSync, readFileSync, readdirSync, statSync } from "node:fs";

import { extractEvidence, segmentStats } from "./evidence.mjs";
import { yieldToCursor } from "./host-guard.mjs";
import { initialState, step } from "./trigger.mjs";
import { loadIgnore } from "./ignore.mjs";
import { buildCapturePayload, worklistJsonPath } from "./capture-payload.mjs";
import {
  worklistEntries, freshNotedSet, gitHead, headMovedByCommit, logCaptureEvent, writePendingCapture, MAX_WORKLIST,
  lastFireAt, lineIndexAfter, findRepoRoot, isColdstartRepo,
} from "./elicit-core.mjs";

// hooks/ sits beside dist/ in both the repo and the published package.
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

// --- Logging -----------------------------------------------------------------
let LOG_FILE = join(tmpdir(), "coldstart-kb-hook.log");
function setLogRoot(root) { if (root) LOG_FILE = join(root, ".coldstart", "kb-hook.log"); }
function log(msg) {
  try { appendFileSync(LOG_FILE, `[${new Date().toISOString()}] elicit: ${msg}\n`); } catch { /* never fail logging */ }
}

// --- Repo-root resolution ----------------------------------------------------
/**
 * The Stop payload's `cwd` tracks the session's shell, which a `cd` inside a Bash
 * call moves, sometimes clean OUT of the repo (e.g. into ~/.claude/…/memory to edit
 * private files). Two incidents shaped the rule:
 *  - 2026-07-25: root was taken raw from cwd, so a foreign absolute path entered the
 *    worklist as if it were repo-local (fixed by #102: freeze root in the marker).
 *  - 2026-08-09 → 2026-11-11: the marker is swept from tmp, so a resumed session's
 *    "first" stop can land mid-session with cwd = the memory dir. findRepoRoot found
 *    nothing, the old `|| cwd` fallback made the memory dir the root, and
 *    logCaptureEvent's mkdir created `<memory>/.coldstart/notebook/`, which the old
 *    marker check (a bare notebook dir) then accepted as a repo in every later session.
 * So: the repo test is isColdstartRepo (files only init / kb write create, see
 * elicit-core.mjs), there is NO raw-dir fallback (no repo found means skip capture),
 * and Claude's `CLAUDE_PROJECT_DIR` (the launch dir, which a `cd` never moves) is
 * preferred when present, so a drifted session still captures into its own repo.
 */
function sessionRoot(state, cwd) {
  const projectDir = String(process.env.CLAUDE_PROJECT_DIR || "");
  const fromProject = projectDir ? findRepoRoot(projectDir) : "";
  if (fromProject) return fromProject;
  if (typeof state.root === "string" && state.root && isColdstartRepo(state.root)) return state.root;
  return findRepoRoot(cwd);
}

// --- Subagent transcript resolution ------------------------------------------
/**
 * Resolve a subagent's transcript, supporting both flat and nested layouts.
 * - Flat: stem/subagents/agent-id.jsonl
 * - Nested (parallel/batched): stem/subagents/workflows/wf_id/agent-id.jsonl
 * Returns "" if the subagents dir is absent or no match is found.
 */
function resolveSubagentTranscript(parentTranscriptPath, agentId) {
  const stem = parentTranscriptPath.replace(/\.jsonl$/, "");
  const flatPath = join(stem, "subagents", `agent-${agentId}.jsonl`);

  // First try flat path.
  if (existsSync(flatPath)) return flatPath;

  // Recursive search for nested layout.
  const filename = `agent-${agentId}.jsonl`;
  const subagentsDir = join(stem, "subagents");
  try {
    if (!existsSync(subagentsDir)) return "";
    // Use recursive option to walk all depths.
    const entries = readdirSync(subagentsDir, { recursive: true, withFileTypes: false });
    for (const entry of entries) {
      if (typeof entry === "string" && entry.endsWith(filename)) {
        const fullPath = join(subagentsDir, entry);
        if (existsSync(fullPath)) return fullPath;
      }
    }
  } catch { /* permission/read error: return empty */ }
  return "";
}

// --- stdin ---------------------------------------------------------------------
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

// --- Manual capture (`--manual --root <dir>`) --------------------------------
// The `/capture-notes` command runs this to fire capture ON DEMAND, bypassing
// the trigger score gate. There is no hook stdin, so there is no session id to
// trust by default. When the host names it (Claude passes `--session
// ${CLAUDE_SESSION_ID}`), that session's marker is resolved exactly, never
// guessed among several. Hosts with no session-id variable on their command
// surface (Cursor, Codex) pass none; soleMarkerUnderRoot below covers the
// common single-session case for them without ever guessing wrong.
//
// It marks the files it LISTED as captured (and nothing else). Without that, a
// manual capture left every file uncaptured, so the next automatic fire re-asked
// for notes on the exact same worklist the user had just written up. The trigger's
// own timing counters (armed / activeStops / stopsSinceFire / quietRun) are left
// untouched, which is what preserves the real guarantee: an on-demand capture
// cannot change WHEN automatic capture fires, only what is still outstanding.
function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
// The main-agent evidence marker for a KNOWN session id. Returns null when the
// sid is empty or its marker is absent/foreign (files don't resolve under root).
function markerForSession(root, sid) {
  if (!sid) return null;
  const p = join(tmpdir(), `coldstart-kb-${sid}-main.json`);
  let state;
  try { state = JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  const files = state && state.files ? Object.keys(state.files) : [];
  if (!files.length || !files.some((rel) => existsSync(join(root, rel)))) return null;
  return { sid, state, path: p };
}
// Hosts with no verified session-id variable on their command surface (Cursor,
// Codex — their commands are plain prompt templates the agent itself runs, with
// no `!`-style substitution to carry a session id into the invocation) can't name
// a session at all. Guessing among several is the wrong-session risk `--session`
// exists to avoid, but when exactly ONE main-agent marker under this root exists
// there is nothing to disambiguate — restore that single-session case instead of
// refusing outright. `-main.json` only: subagent markers never own a worklist.
function soleMarkerUnderRoot(root) {
  const re = /^coldstart-kb-(.+)-main\.json$/;
  let entries;
  try { entries = readdirSync(tmpdir()); } catch { return { marker: null, ambiguous: false }; }
  const candidates = [];
  for (const name of entries) {
    const m = re.exec(name);
    if (!m) continue;
    const found = markerForSession(root, m[1]);
    if (found) candidates.push(found);
  }
  if (candidates.length === 1) return { marker: candidates[0], ambiguous: false };
  if (candidates.length > 1) return { marker: null, ambiguous: true };
  return { marker: null, ambiguous: false };
}
if (process.argv.includes("--manual")) {
  try {
    const rootArg = argValue("--root");
    // Walk up to a real coldstart repo; none → refuse, since the worklist write below
    // would otherwise create .coldstart/notebook/ in a non-repo (the memory-dir bug).
    const root = findRepoRoot(rootArg ? resolve(rootArg) : process.cwd());
    if (!root) {
      process.stdout.write("Not inside a coldstart repo (no .coldstart/.coldstartignore or .coldstart/notebook/okf.yaml) — run `coldstart init` in the repo first.\n");
      process.exit(0);
    }
    setLogRoot(root);
    const sidArg = String(argValue("--session") || "").replace(/[^A-Za-z0-9_-]/g, "");
    let found = sidArg ? markerForSession(root, sidArg) : null;
    if (!sidArg) {
      const sole = soleMarkerUnderRoot(root);
      if (sole.ambiguous) {
        process.stdout.write(
          "Multiple sessions have notebook-capture evidence in this repo, and this host can't tell\n" +
          "/capture-notes which one you mean — pass --session <id> if your host exposes one, or close\n" +
          "the other sessions working here so only one remains.\n",
        );
        log(`MANUAL ambiguous-no-session root=${root}`);
        process.exit(0);
      }
      found = sole.marker;
      if (found) log(`MANUAL sole-marker-fallback sid=${found.sid} root=${root}`);
    }
    if (!sidArg && !found) {
      process.stdout.write(
        "No notebook-capture evidence for this repo yet — it accrues as you read and edit files.\n" +
        "Do a turn or two of real work here, then run /capture-notes again.\n",
      );
      log(`MANUAL no-session root=${root}`);
      process.exit(0);
    }
    if (!found) {
      process.stdout.write(
        "No notebook-capture evidence for THIS session in this repo yet — it accrues as you read\n" +
        "and edit files. Do a turn or two of real work here, then run /capture-notes again.\n",
      );
      log(`MANUAL no-marker-for-session sid=${sidArg} root=${root}`);
      process.exit(0);
    }
    log(`MANUAL session sid=${found.sid} root=${root}`);
    const { sid, state, path: markerPath } = found;
    // A manual /capture-notes is an EXPLICIT request to write up THIS session's
    // work, so its scope is everything worked on — not merely what an automatic
    // fire has yet to offer. Files EDITED this session are the highest-value
    // notes (the fix, a brand-new helper), and an earlier automatic fire may
    // have already marked them `captured` — a flag that means "offered once",
    // never "a good note exists". Excluding them left the single most valuable
    // note unwritten and a now-stale note unfixed (the Bug-1 report). So:
    // include every edited file regardless of the flag, and drop only READ-ONLY
    // files that were already offered (re-listing those on demand is just
    // noise) AND whose worklist is still live. A captured read-only file whose
    // durable worklist pair is gone (write failure, or hand-deleted since) has
    // no live checklist anywhere naming it — re-including it here is the only
    // way it is ever offered again, and it can't double-nag since there is
    // nothing else currently showing it. Rank most-worked first (edits →
    // retouches → reads) so new/edited files lead; the per-file annotations
    // flag when a fresh note needs nothing.
    const worklistLost = !existsSync(worklistJsonPath(root, sid, "main"));
    if (worklistLost) log(`MANUAL worklist-artifact-missing session=${sid} — recovering captured read-only files too`);
    const files = Object.entries(state.files)
      .filter(([, f]) => (f.reads + f.edits + f.gs) > 0 && (f.edits > 0 || !f.captured || worklistLost))
      .sort((a, b) => (b[1].edits - a[1].edits)
        || ((b[1].retouches || 0) - (a[1].retouches || 0))
        || (b[1].reads - a[1].reads))
      .map(([rel]) => rel);
    if (!files.length) {
      process.stdout.write("Everything worked on so far is already captured — nothing new to write right now.\n");
      log(`MANUAL nothing-new session=${sid}`);
      process.exit(0);
    }
    const entries = worklistEntries(CLI, root, files, state.files, log);
    // Manual capture resolves the invoking session's MAIN marker (markerForSession
    // targets `-main.json`), so its worklist is the main agent's.
    const payload = buildCapturePayload({ root, cli: CLI, sid, aid: "main", entries, envelope: "manual" });
    // Mark ONLY the files actually LISTED (the worklist caps its display to
    // MAX_WORKLIST) captured — any overflow stays uncaptured so it rolls into
    // the next capture rather than being marked done but never shown. Re-read
    // first: a Stop hook may have written the marker since we loaded it, and we
    // must not clobber its counters. Best-effort — a failure here costs a
    // duplicate ask, never the payload the user asked for.
    try {
      const live = JSON.parse(readFileSync(markerPath, "utf8"));
      if (live && live.files) {
        for (const rel of files.slice(0, MAX_WORKLIST)) if (live.files[rel]) live.files[rel].captured = true;
        writeFileSync(markerPath, JSON.stringify(live));
      }
    } catch (e) { log(`MANUAL mark-captured skipped ${e}`); }
    logCaptureEvent(root, { event: "fire", reason: "manual", session: sid, files: files.length });
    log(`FIRE manual session=${sid} files=${files.length}`);
    process.stdout.write(payload + "\n");
    process.exit(0);
  } catch (e) {
    log(`MANUAL error ${e?.stack || e}`);
    process.stdout.write("Could not assemble a capture worklist right now.\n");
    process.exit(0);
  }
}

(async () => {
  let input = {};
  try {
    const raw = await readStdin();
    if (raw && raw.trim()) input = JSON.parse(raw);
  } catch (e) { log(`bad stdin ${e}`); }

  try {
    const cwd = String(input.cwd || "");
    setLogRoot(process.env.CLAUDE_PROJECT_DIR || cwd);

    // Cursor also runs .claude/settings.json hooks: its own cursor-kb-elicit.mjs steps this session's trigger
    // (host-guard.mjs); two writers on one trigger state, one of them evidence-blind, corrupt it.
    if (yieldToCursor(input, "cursor-kb-elicit.mjs")) { log("SKIP cursor-runs-its-own-capture"); process.exit(0); }

    // Guard 1: already inside a hook-induced continuation → let it stop.
    if (input.stop_hook_active === true) { log("SKIP stop_hook_active"); process.exit(0); }

    // Guard 0: no identifiable session → fail open.
    const sid = String(input.session_id || "").replace(/[^A-Za-z0-9_-]/g, "");
    if (!sid) { log("SKIP no-session-id"); process.exit(0); }

    const aid = String(input.agent_id || "main").replace(/[^A-Za-z0-9_-]/g, "") || "main";
    const isSubagent = input.hook_event_name === "SubagentStop";

    // Guard: compaction subagents read transcripts, not code—skip silently.
    if (isSubagent && aid.startsWith("acompact")) {
      log(`SKIP compaction-agent session=${sid} agent=${aid}`);
      process.exit(0);
    }

    // On SubagentStop, transcript_path is the PARENT's transcript (confirmed:
    // claude-code#11396); the sub's own lives at stem/subagents/agent-id.jsonl
    // (flat) or stem/subagents/workflows/wf_id/agent-id.jsonl (nested).
    let transcriptPath = String(input.transcript_path || "");
    if (isSubagent) {
      const own = String(input.agent_transcript_path || "") ||
        (aid !== "main" && transcriptPath
          ? resolveSubagentTranscript(transcriptPath, aid)
          : "");
      if (!own || !existsSync(own)) {
        log(`SKIP subagent-transcript-missing session=${sid} agent=${aid} tried=${own || "n/a"}`);
        process.exit(0);
      }
      transcriptPath = own;
    }
    if (!transcriptPath || !existsSync(transcriptPath)) { log("SKIP no-transcript"); process.exit(0); }

    const marker = join(tmpdir(), `coldstart-kb-${sid}-${aid}.json`);
    let state = null;
    try {
      const parsed = JSON.parse(readFileSync(marker, "utf8"));
      if (parsed && parsed.v === 2) state = parsed;
    } catch { /* first Stop of this session (or a pre-v5 marker: start fresh) */ }
    const freshMarker = !state; // no valid prior marker: we're attaching, not resuming our own place
    if (!state) state = initialState();

    // Freeze the repo root in the marker: derive it once (walk-up from cwd), then
    // reuse the stored value on every later stop so a mid-session `cd` out of the
    // repo can never re-point root at a foreign tree. Fall back to the raw cwd only
    // when neither a stored root nor a `.coldstart` ancestor exists. CLAUDE_PROJECT_DIR
    // overrides all of this when present (sessionRoot).
    const root = sessionRoot(state, cwd);
    if (!root) { log(`SKIP not-a-coldstart-repo cwd=${cwd}`); process.exit(0); }
    state.root = root;
    setLogRoot(root);
    const ignore = loadIgnore(root);

    // This stop's transcript slice (everything since the last processed line).
    const text = readFileSync(transcriptPath, "utf8");
    const lines = text.split("\n");
    // A newline-terminated transcript splits to a phantom trailing "" — counting
    // it as a consumed line would push the offset one past the last real line and
    // silently skip the FIRST line appended next stop (dropping a tool_use → its
    // file's evidence). Trim it so the offset tracks real lines only.
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    // A transcript SHORTER than our stored offset was replaced out from under us
    // — Claude Code's /compact rewrites it far shorter (also log rotation). The
    // offset now points past the end, so slice() would return an empty segment
    // and silently drop this turn's (and every later turn's) evidence until the
    // line count grows back. Reset to reprocess the new transcript from its start.
    if (state.lineCount > lines.length) state.lineCount = 0;

    // Fresh marker + a transcript that predates it: RECOVER the offset, don't guess it.
    //
    // The marker lives in the OS temp dir and is swept every few days, so a session
    // resumed across days keeps losing its read offset while the transcript keeps the
    // whole history. Until 2026-09-19 this was handled by "transcript > 400 lines ⇒
    // assume already accounted for ⇒ snap the offset to the END", which threw away
    // every read and edit since the last sweep. Line count cannot answer that
    // question: 62 of 121 transcripts in this repo pass 400 lines in ONE sitting, so
    // an ordinary long task was read as stale history and silently dropped (the
    // reported symptom: a long single-prompt task finishes, /capture-notes says it
    // was never asked to write anything).
    //
    // So ask the durable record instead of a proxy. capture.jsonl survives the sweep
    // and stamps every fire with session + ts, so the last fire marks the exact point
    // up to which this session was already asked for notes. Resume THERE: everything
    // before it was offered, everything after it never was. No fire on record ⇒ this
    // session has never been asked for anything ⇒ replay in full, however large,
    // because losing unasked work is the failure that matters.
    //
    // Known gap: files that a fire ranked past MAX_CAPTURE_FILES were read before
    // that fire, so a sweep still forgets them. Bounded and far smaller than
    // dropping the whole span; revisit only with evidence it bites.
    // Subagents keep their own one-shot path below (a fresh aid-marker is normal).
    if (freshMarker && !isSubagent) {
      const since = lastFireAt(root, sid);
      const resumeAt = since ? lineIndexAfter(lines, since) : 0;
      if (resumeAt > 0) {
        state.lineCount = resumeAt;
        logCaptureEvent(root, { event: "reattach", session: sid, lines: lines.length, resumeAt, since });
        log(`REATTACH session=${sid} lines=${lines.length} resumeAt=${resumeAt} since=${since}`);
      } else {
        log(`REPLAY session=${sid} lines=${lines.length} (no fire on record for this session)`);
      }
    }

    const segment = lines.slice(state.lineCount).join("\n");
    state.lineCount = lines.length;

    // Evidence: contentRead tiers only, ignore-filtered. Mentions never count.
    const raw = extractEvidence(segment, root);
    const delta = new Map();
    for (const [rel, r] of raw) {
      if (r.reads + r.edits + r.gs === 0) continue;
      if (ignore(rel)) continue;
      delta.set(rel, r);
    }

    // --- Subagent path: one-shot, no trigger. Offer once, block-deliver. ------
    if (isSubagent) {
      const offered = new Set(Object.keys(state.files));
      const fresh = [...delta.keys()].filter((rel) => !offered.has(rel));
      for (const rel of fresh) state.files[rel] = { ...delta.get(rel), captured: true };
      writeFileSync(marker, JSON.stringify(state));
      if (!fresh.length) { log(`FAST-EXIT subagent no-new-files session=${sid} agent=${aid}`); process.exit(0); }
      const entries = worklistEntries(CLI, root, fresh, Object.fromEntries(fresh.map((rel) => [rel, delta.get(rel)])), log);
      const payload = buildCapturePayload({ root, cli: CLI, sid, aid, entries, envelope: "subagent" });
      logCaptureEvent(root, { event: "fire", reason: "subagent", session: sid, agent: aid, files: fresh.length });
      log(`FIRE subagent session=${sid} agent=${aid} files=${fresh.length}`);
      process.stdout.write(JSON.stringify({ decision: "block", reason: payload }));
      process.exit(0);
    }

    // --- Main path: trigger state machine -------------------------------------
    const head = gitHead(root);
    // only a COMMIT is a task boundary: a checkout or pull (often in another terminal) just re-bases the fingerprint
    const headMoved = Boolean(state.head && head && head !== state.head);
    const headDrift = headMoved && headMovedByCommit(root, state.head);
    if (headMoved && !headDrift) log(`HEAD moved without a commit session=${sid} ${state.head.slice(0, 7)}→${head.slice(0, 7)}: no drift fire`);
    state.head = head || state.head;

    const stats = segmentStats(segment);
    const freshNoted = freshNotedSet(CLI, root, [...delta.keys()].filter((rel) => !state.files[rel]), log);

    const { state: next, decision } = step(state, {
      delta,
      synthesis: stats.synthesis,
      freshNoted,
      headDrift,
    });
    writeFileSync(marker, JSON.stringify(next));

    if (!decision) {
      log(`TICK session=${sid} stop=${next.stop} active=${next.activeStops} quiet=${next.quietRun} armed=${next.armed} files=${Object.keys(next.files).length} delta=${delta.size}`);
      process.exit(0);
    }

    const entries = worklistEntries(CLI, root, decision.files, next.files, log);
    logCaptureEvent(root, {
      event: "fire", reason: decision.fire, mode: decision.mode, session: sid,
      score: decision.score, files: decision.files.length, stop: next.stop, fires: next.fires,
    });
    log(`FIRE ${decision.fire} mode=${decision.mode} session=${sid} score=${decision.score} files=${decision.files.length}`);

    if (decision.mode === "block") {
      const payload = buildCapturePayload({ root, cli: CLI, sid, aid, entries, envelope: "block" });
      process.stdout.write(JSON.stringify({ decision: "block", reason: payload }));
    } else {
      // Non-blocking: kb-recall delivers this with the user's next prompt.
      const payload = buildCapturePayload({ root, cli: CLI, sid, aid, entries, envelope: "inject" });
      writePendingCapture(sid, decision.fire, payload);
    }
  } catch (e) {
    log(`handler ${e?.stack || e}`); // fail-open: no stdout → stop allowed
  }
  process.exit(0);
})();
