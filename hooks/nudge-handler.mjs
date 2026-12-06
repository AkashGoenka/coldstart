/**
 * nudge-handler.mjs — PostToolUse nudge for coldstart `find`/`gs`, CLI and MCP.
 *
 * The agent may reach coldstart via the CLI (Bash `coldstart find/gs`) or the MCP
 * tools (`mcp__coldstart__find/gs`). normalizeColdstartCall rewrites an MCP call
 * into the equivalent CLI command string so every detector below runs unchanged on
 * either surface — same logic, only the entry tool name differs.
 *
 * Fires advisory nudges (additionalContext) at the moments the agent's search
 * behaviour goes wrong. Detectors, each fires sparingly:
 *
 *   1. READ-AFTER-2-FINDS  — ran `coldstart find` twice with no Read/gs in between
 *                            => stop searching, open a candidate.
 *   2. EMPTY-SEARCH        — a grep/glob/shell-find returned nothing
 *                            => empty != absent; refine find or read what you have.
 *   3. NONFIND-SHELL-3     — 3 non-find search/shell calls since last find/Read/gs
 *                            => the spiral; embedder installed → ask `kb search` a
 *                            question (or find the exact name); else find or read.
 *
 * Every nudge that FIRES is logged (detector id) to .metrics/nudge-log.jsonl.
 *   3b. NO-NEW-EVIDENCE    — a grep/find CONFINED to files already in context
 *                            => re-checks surfaced data, can't reveal a new file.
 *                            Recall-safe: any call surfacing a new file is silent.
 *   4. CHECKPOINT          — every CHECKPOINT_EVERY tool calls
 *                            => can you answer from what you've read? name the gap.
 *   5. GS-OVER-SLICE       — sliced the SAME file with `gs` >= GS_SLICE_CAP times
 *                            => you have its bodies + pointers; answer or move on.
 *   6. GS-REGUESS          — re-called `gs --symbol` on a file that just returned
 *                            the method-menu fallback => pick from the menu.
 *   7. CO-CHANGE           — an Edit/Write landed and >=2 distinct files are in play
 *                            => the files git history says move with them (a habit,
 *                            NOT a dependency). See cochange-nudge.mjs.
 *
 * Also REGISTERS the canonical key of every SUCCESSFUL (non-empty) find into
 * `seen_find_queries` — the PreToolUse guard (find-preguard) denies a re-run of
 * a registered key. The key fn is shared (canonical-find-key.mjs); it MUST match
 * the guard exactly or the deny-key and registration-key drift.
 *
 * State per (session,agent) in /tmp. Fail-open: any error → null (runHook swallows).
 *
 * Ported 1:1 from find-nudge.py. Thresholds below are the same defaults.
 */

import { phrases } from "./surface.mjs";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { canonicalFindKey } from "./canonical-find-key.mjs";
import { normalizeColdstartCall } from "./coldstart-call.mjs";
import { coChangeNudge } from "./cochange-nudge.mjs";
import { bashContentRead } from "./evidence.mjs";
import { findNudgeStatePath } from "./nudge-state-path.mjs";
import { embedderDisabled } from "./embed-client.mjs";

/** One line per nudge that FIRED, beside the notebook's other metrics (stage-2 eval: follow rate = a `kb search`
 *  within a few calls of a nudge that suggested it). Only when the repo already has a notebook: a log write must
 *  never create `.coldstart/` in a repo that has none. Fail-open. */
function logNudge(root, event) {
  try {
    if (!root || !existsSync(join(root, ".coldstart", "notebook", ".raw"))) return;
    const dir = join(root, ".coldstart", "notebook", ".metrics");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "nudge-log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    /* never fail a tool call on a log */
  }
}

// ---- detector thresholds (tune freely) ----
const FINDS_BEFORE_READ = 2; // (1) nudge to read after this many finds w/o a Read/gs
const NONFIND_SHELL_STREAK = 3; // (3) nudge after this many non-find search/shell calls
const CHECKPOINT_EVERY = 12; // (4) checkpoint nudge cadence, in tool calls
const GS_SLICE_CAP = 3; // (5) nudge once gs has sliced the SAME file this many times
const EMPTY_NUDGE_CAP = 2; // (2) max empty-search nudges per session
const REDUNDANT_CAP = 6; // (3b) max no-new-evidence nudges per session

// coldstart find (the GOOD locator)
const FIND_RE = /coldstart\s+find\b|index\.js\s+find\b/;
// coldstart gs (the GOOD reader — slices symbol bodies): read-equivalent for the
// spiral, but with its own abuse modes (over-slice, re-guess after a menu fallback).
const GS_RE = /coldstart\s+gs\b|index\.js\s+gs\b/;
// coldstart kb (notebook search/write) — proves the session is coldstart-aware.
const KB_RE = /coldstart\s+kb\b|index\.js\s+kb\b/;
// the gs menu-fallback marker (printed when --symbol isn't a declared symbol)
const GS_FALLBACK_RE = /NOT a declared symbol here|no declared symbol matches/;
// search/shell that ISN'T coldstart find/gs — the spiral surface.
// `cat` USED TO BE LISTED HERE and must not come back: it prints a whole file,
// which is a Read by another name. Counting it as a spiral call meant an agent
// working entirely through the shell (cat/head/sed -n, the auto-mode default)
// got told it was "spiralling" for doing the exact thing the nudge asks for —
// three cats of three different files fired the anti-grep nudge. Reading is
// classified by bashContentRead (shared with evidence.mjs), not by this regex.
const SEARCH_RE =
  /(^|[;&|]|\s)(grep|egrep|fgrep|rg)\b|git\s+grep|git\s+log|(^|[;&|]|\s)find\s|(^|[;&|]|\s)ls\b/;
const GS_FILE_RE = /(?:coldstart|index\.js)\s+gs\s+(\S+)/;

// The checkpoint (detector 4) only makes sense when the agent may be SPINNING IN
// SEARCH — never mid-implementation. A write is the signal that it is producing,
// not spinning. Fast per-call detection: structured write tools + write-shaped
// shell (sed -i, redirections, cp/mv/rm, git apply/checkout…). This is the
// fallback; git ground-truth (below) is authoritative when the repo is a git repo.
const WRITE_TOOLS = new Set([
  "Edit", "Write", "MultiEdit", "NotebookEdit", // Claude
  "apply_patch", "edit_file", "write_file", "create_file", // Codex / Cursor / MCP writers
]);
const WRITE_CMD_RE =
  /(^|[\s;&|(])(sed\s+-i|tee|dd|truncate|patch|apply_patch|cp|mv|rm|mkdir|touch|install)\b|>>?(?!\s*\/dev\/null)|git\s+(apply|checkout|restore|stash|reset|revert|commit|mv|rm)\b/;

// Genuine, tool-agnostic write detection: hash the working-tree state so ANY
// modification (Edit, sed -i, >>, an MCP writer, a new or deleted file) changes
// it, while pure reads leave it untouched. Empty string when git is unavailable
// (no repo / no commits / no git) — callers fall back to the fast signal above.
// porcelain catches added/removed/untracked files; shortstat catches further
// edits to an already-dirty file. Verified across write modalities 2026-07-10.
function gitFingerprint(root) {
  try {
    const opts = { cwd: root, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
    const status = execFileSync("git", ["status", "--porcelain=v1"], opts);
    const stat = execFileSync("git", ["diff", "HEAD", "--shortstat"], opts);
    return createHash("sha1").update(status + " " + stat).digest("hex").slice(0, 16);
  } catch {
    return "";
  }
}

// Current HEAD (short sha), or "" when unavailable. The fingerprint above reads
// the working-tree DIFF against HEAD, so a HEAD move (branch switch / commit /
// rebase) can shift it without the agent writing anything — we compare HEAD
// across checkpoints and distrust the fingerprint whenever it moved.
function gitHead(root) {
  try {
    const opts = { cwd: root, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true };
    return execFileSync("git", ["rev-parse", "HEAD"], opts).trim().slice(0, 12);
  } catch {
    return "";
  }
}

// Evidence store regexes — paths printed in ANY output, and files named as ARGS.
// The lookbehind starts a match only where a path-like run begins. Without it every start position inside a long
// run with no extension rescans to the run's end (quadratic: ~700 ms on 20 KB, flaked Windows regex-safety). Same
// matches: a greedy match from the run start always ends at the run's last extension, so no later start could match.
const PATH_RE = /(?<![\w./-])[\w./-]+\.(?:py|js|jsx|ts|tsx|htm|html|vue|json|scss|css|rb|java)/g;
const FILE_ARG_RE =
  /(?<![\w/])([\w][\w./-]*\.(?:py|js|jsx|ts|tsx|htm|html|vue|json|scss|css|rb|java))\b/g;

/** Mirror of find-nudge.py result_text: extract the raw text payload of a tool
 * response, collapsing a present-but-empty stdout to "" (NOT to the JSON of the
 * whole envelope, which would hide emptiness). */
function resultText(input) {
  let r = input.tool_response;
  if (r === undefined) r = input.tool_output;
  if (r === undefined || r === null) return null;
  if (typeof r === "string") return r;
  if (Array.isArray(r)) {
    return r
      .map((x) => (x && typeof x === "object" ? x.text || "" : String(x)))
      .join(" ");
  }
  if (typeof r === "object") {
    const KEYS = ["stdout", "stderr", "content", "output", "result"];
    if (KEYS.some((k) => k in r)) {
      return KEYS.map((k) => String(r[k] ?? "")).join("");
    }
    return JSON.stringify(r);
  }
  return String(r);
}

function matchAllGroup(re, s, group) {
  const found = new Set();
  if (!s) return found;
  for (const m of s.matchAll(re)) found.add(group ? m[group] : m[0]);
  return found;
}

/** The pattern the agent is grepping for — first quoted string or bare arg
 *  after the grep/rg invocation. Empty when nothing sensible is extractable. */
function grepPattern(cmd) {
  const m = String(cmd || "").match(
    /(?:^|[;&|]\s*|\s)(?:grep|egrep|fgrep|rg|git\s+grep)\s+(?:-[\w=-]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s'"|;&-]\S*))/,
  );
  return m ? (m[1] || m[2] || m[3] || "").replace(/[\\^$.*+?()[\]{}]/g, " ").trim() : "";
}

/**
 * @param {any} input parsed PostToolUse stdin payload
 * @returns {object|null} an additionalContext envelope, or null for no nudge
 */
export default function handle(input) {
  const sid = input.session_id || "default";
  const aid = input.agent_id || ""; // set when inside a subagent
  const tin = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  // Collapse CLI and MCP coldstart calls to one shape: an MCP find/gs becomes a
  // synthetic `coldstart find/gs ...` Bash command so the detectors run unchanged.
  const { tool, cmd } = normalizeColdstartCall(input.tool_name || "", tin);
  const out = resultText(input);

  const key = aid ? `${sid}_${aid}` : sid;
  const stateFile = findNudgeStatePath(key);
  const st = {
    seen_find: false,
    total: 0,
    finds_since_read: 0,
    nonfind_streak: 0,
    empty_fired: 0,
    last_checkpoint: 0,
    read_fired: false,
    shell_fired: false,
    gs_counts: {},
    gs_slice_fired: [],
    last_gs_fallback: "",
    gs_reguess_fired: false,
    held_files: [],
    redundant_fired: 0,
    seen_find_queries: [],
    wrote_since_ckpt: false, // (4) any write since the last checkpoint window
    git_fp: "", // (4) working-tree fingerprint at the last checkpoint
    git_head: "", // (4) HEAD at the last checkpoint — a move invalidates the fp diff
  };
  try {
    Object.assign(st, JSON.parse(readFileSync(stateFile, "utf8")));
  } catch {
    /* defaults */
  }

  // classify this call
  const isFind = tool === "Bash" && FIND_RE.test(cmd);
  const isGs = tool === "Bash" && GS_RE.test(cmd);
  const isKb = tool === "Bash" && KB_RE.test(cmd);
  let gsFile = "";
  if (isGs) {
    const gm = GS_FILE_RE.exec(cmd);
    gsFile = gm ? gm[1] : "";
  }
  const prevFallback = st.last_gs_fallback || ""; // set by the PREVIOUS gs call's output
  const isReadTool = tool === "Read";
  // gs/find/kb are tools, not the grep-spiral, even when piped to head/grep
  const isSearch =
    tool === "Grep" ||
    tool === "Glob" ||
    (tool === "Bash" && !isFind && !isGs && !isKb && SEARCH_RE.test(cmd));
  // Shell-mediated reads — `cat`/`head`/`sed -n`/`jq`, and inline scripts in any
  // language that open a file (`node -e '…readFileSync…'`, `python3 -c '…open(…)…'`).
  // Agents read through the shell as readily as through the Read tool, and a
  // nudge that only recognises the tool mistakes a working agent for a stuck one.
  // A command that ALSO searches (`cat x | grep y`) stays a search: the grep is
  // the operative half, and the spiral detector should still see it.
  const isBashRead =
    tool === "Bash" && !isFind && !isGs && !isKb && !isSearch && bashContentRead(cmd);
  const isRead = isReadTool || isBashRead;
  const isNonfindShell = isSearch;
  // Producing, not spinning — used only to gate the checkpoint (detector 4).
  const isWrite = WRITE_TOOLS.has(tool) || (tool === "Bash" && WRITE_CMD_RE.test(cmd));

  const _ob = out !== null && out !== undefined ? out.trim().toLowerCase() : null;
  const outEmpty =
    _ob !== null &&
    (_ob === "" ||
      _ob.includes("completed with no output") ||
      _ob === "no matches found" ||
      _ob === "no files found");

  st.total += 1;
  if (isWrite) st.wrote_since_ckpt = true;
  // seen_find gates the spiral detectors (3/3b): they stay silent for sessions that
  // never touch coldstart at all (deliberate — this hook must not nag non-users).
  // Any coldstart surface proves awareness: find (set below on the find branch),
  // gs, a kb call, or a kb-recall injection (kb-recall.mjs pre-seeds this flag) —
  // a note-implanted session may legitimately skip `find` because the note handed
  // it the files, and it still needs the anti-grep-spiral coverage (the q23 case).
  if (isGs || isKb) st.seen_find = true;
  const msgs = []; // [priority, text]; lower priority number = more urgent, wins
  const say = phrases(input.cwd); // CLI commands or MCP tool names, as `init` recorded (hooks/surface.mjs)

  // --- evidence: what files THIS call touched, and which are genuinely NEW ---
  const held = new Set(st.held_files || []);
  const outFiles = matchAllGroup(PATH_RE, out, 0);
  const cmdFiles = matchAllGroup(FILE_ARG_RE, cmd, 1);
  if (isReadTool) {
    const rp = typeof tin.file_path === "string" ? tin.file_path : "";
    if (rp) cmdFiles.add(rp);
  }
  const scope = new Set([...outFiles, ...cmdFiles]);
  const novel = [...scope].filter((f) => !held.has(f)); // files newly in context

  if (isFind) {
    st.seen_find = true;
    st.finds_since_read += 1;
    st.nonfind_streak = 0;
    st.shell_fired = false;
    // register the canonical key ONLY on a successful (non-empty) result, so the
    // PreToolUse guard never blocks a retry of a find that errored/returned nothing.
    if (out && !outEmpty) {
      const ck = canonicalFindKey(cmd);
      if (ck && !st.seen_find_queries.includes(ck)) {
        st.seen_find_queries = st.seen_find_queries.concat([ck]);
      }
    }
    if (st.finds_since_read >= FINDS_BEFORE_READ && !st.read_fired) {
      st.read_fired = true;
      msgs.push([
        2,
        `You've run ${say.find()} ${st.finds_since_read}× without opening a file. ` +
          "The page already ranks candidates and shows symbol + body lines WITH line numbers — " +
          "stop searching and READ the 1–2 most promising now. Refine the query only if a file's " +
          "actual contents send you elsewhere.",
        "read-after-finds",
      ]);
    }
  } else if (isRead) {
    st.finds_since_read = 0;
    st.nonfind_streak = 0;
    st.read_fired = false;
    st.shell_fired = false;
  } else if (isGs) {
    // gs opens file content — credit it like a Read for the spiral/find counters.
    st.finds_since_read = 0;
    st.nonfind_streak = 0;
    st.read_fired = false;
    st.shell_fired = false;
    const counts = st.gs_counts || {};
    counts[gsFile] = (counts[gsFile] || 0) + 1;
    st.gs_counts = counts;
    const fired = st.gs_slice_fired || [];
    // (6) GS-REGUESS — the previous gs on THIS file returned the method menu, and
    // the agent is slicing it again instead of picking a name from that menu.
    if (gsFile && prevFallback === gsFile && !st.gs_reguess_fired) {
      st.gs_reguess_fired = true;
      msgs.push([
        2,
        `\`${gsFile}\` just returned its method MENU — the \`--symbol\` name you passed isn't declared ` +
          "there. Pick a name from that menu, or `Read` the file. Re-calling `gs --symbol` with another " +
          "guessed name on the same file is the single most common wasted call — you already have the menu.",
        "gs-reguess",
      ]);
    } else if (gsFile && counts[gsFile] >= GS_SLICE_CAP && !fired.includes(gsFile)) {
      // (5) GS-OVER-SLICE — sliced one file enough times; you have it.
      fired.push(gsFile);
      st.gs_slice_fired = fired;
      msgs.push([
        2,
        `You've sliced \`${gsFile}\` ${counts[gsFile]}× with \`gs\` — you have its bodies plus the ` +
          "`calls:`/`callers:` pointers, so you almost certainly have enough of THIS file. Answer from " +
          "what you have, `Read` it whole if you need lines BETWEEN symbols, or follow a pointer to a " +
          "DIFFERENT file. Stop re-slicing this one.",
        "gs-over-slice",
      ]);
    }
  } else if (isNonfindShell && st.seen_find) {
    st.nonfind_streak += 1;
    // (3b) NO-NEW-EVIDENCE — per-call: this grep/find is confined to files the
    // agent ALREADY has in context, so it surfaced nothing new.
    const confined = scope.size > 0 && novel.length === 0 && !outEmpty;
    if (confined && (st.redundant_fired || 0) < REDUNDANT_CAP) {
      st.redundant_fired = (st.redundant_fired || 0) + 1;
      const heldHits = [...scope].sort().slice(0, 3);
      const names = heldHits.map((f) => "`" + f + "`").join(", ");
      msgs.push([
        1,
        `This search only touched files you ALREADY have in context — ${names}. You surfaced or read ` +
          "them earlier, so re-grepping them returns lines you already hold; it cannot reveal a new file. " +
          "The answer is in the results already in your context — RE-READ those (the find/gs page, the " +
          "files you opened) and answer the task now. Only search if you can name a genuinely NEW file, " +
          "identifier, or directory you have not yet covered.",
        "no-new-evidence",
      ]);
    } else if (st.nonfind_streak >= NONFIND_SHELL_STREAK && !st.shell_fired) {
      // (3) generic spiral fallback — non-find streak, but nothing was re-checked
      st.shell_fired = true;
      // With the embedder installed, a QUESTION to kb search ranks files better than the agent's keywords
      // (eval-ask1: 47 vs 41 of 70 grep/find moments in the top 3); without it, worse (36), so find stays the ask.
      const ask = !embedderDisabled();
      const pat = grepPattern(cmd);
      msgs.push([
        3,
        `${st.nonfind_streak} non-find search/shell calls since your last ${say.find()}/Read — ` +
          "this is the spiral. " +
          (ask
            ? "If you know WHAT you want to learn but not where it lives, ask it as a question: " +
              `${say.kbSearch(`<what you want to know${pat ? ` about ${pat}` : ""}, in one sentence>`)} — it ` +
              "returns past agents' notes AND the code files ranked for your question. If you know the exact name, " +
              `${say.find("<name>")} instead, or Read a candidate you already have.`
            : `${say.find()} already body-scans the top files and ranks on filenames and symbols, not just body ` +
              "text. Add the missing term and re-run it, or Read a candidate you already have.") +
          " Reserve grep for a literal body string you KNOW exists.",
        ask ? "spiral-ask" : "spiral",
        pat,
      ]);
    }
  }

  // (2) empty search result — independent, capped
  if (isSearch && outEmpty && st.empty_fired < EMPTY_NUDGE_CAP) {
    st.empty_fired += 1;
    msgs.push([
      4,
      "That search returned nothing. An empty result only tells you the term doesn't appear here — it is " +
        "not evidence the thing is absent. If you're grepping a specific FILE for an identifier, run " +
        `${say.gs("<file>", "<token>")} instead: it returns the body lines where the token appears ` +
        "(it greps in-tool), so you don't have to guess at spelling." +
        (!embedderDisabled()
          ? " If you're hunting for WHERE something lives, ask it as a question instead: " +
            `${say.kbSearch("<what you want to know, in one sentence>")} (notes + ranked code files).`
          : ""),
      embedderDisabled() ? "empty" : "empty-ask",
      grepPattern(cmd),
    ]);
  }

  // record whether THIS gs call hit the menu fallback, so the NEXT call can detect a re-guess
  if (isGs) {
    st.last_gs_fallback = out && GS_FALLBACK_RE.test(out) ? gsFile : "";
  }

  // (4) checkpoint — periodic, lowest urgency. Fires ONLY when the agent may be
  // spinning in search: suppressed whenever a write happened in the window, so it
  // never nags mid-implementation (where "stop searching and answer" is nonsense).
  // git is authoritative when present (ground-truth over the whole window); the
  // fast per-call signal covers the first window and non-git repos.
  if (st.total - st.last_checkpoint >= CHECKPOINT_EVERY) {
    st.last_checkpoint = st.total;
    const headNow = gitHead(input.cwd);
    const fpNow = gitFingerprint(input.cwd);
    // Trust the git working-tree diff only with a prior baseline AND an unmoved
    // HEAD — a branch switch / commit / rebase shifts the whole tree and would
    // read as a spurious write. Otherwise (first window, no git, or HEAD moved)
    // the fast per-call signal governs: it tracks the agent's own writes and is
    // immune to branch movement.
    const gitUsable = !!fpNow && !!st.git_fp && !!headNow && headNow === st.git_head;
    const wrote = gitUsable ? fpNow !== st.git_fp : st.wrote_since_ckpt;
    if (fpNow) st.git_fp = fpNow;
    if (headNow) st.git_head = headNow;
    st.wrote_since_ckpt = false;
    if (!wrote) {
      msgs.push([
        5,
        `Checkpoint (${st.total} tool calls). If you are searching or investigating, stop and think ` +
          "before the next call (if you are mid-implementation, disregard this):\n" +
          "1. Restate the task in one sentence — what is the ONE thing it asks for?\n" +
          "2. List the files you have already surfaced or read that bear on it.\n" +
          "3. Can you answer (1) from (2)? If YES — write the answer now and stop searching; you almost " +
          "certainly have enough.\n" +
          "4. Only if NO — name the single specific fact still missing, and make the next call target ONLY " +
          "that. Do not re-run a search whose results are already in your context.",
        "checkpoint",
      ]);
    }
  }

  // (7) CO-CHANGE — an edit just landed; name the files git history says move with
  //     it. Its state is a SEPARATE file with its own lifecycle (cleared on every
  //     user message), deliberately not folded into `st` above, which the search
  //     detectors and the preguard's deny-key depend on.
  const coChange = coChangeNudge(input, key);
  if (coChange) msgs.push([3, coChange, "co-change"]);

  // merge THIS call's evidence into the store (after novelty was computed above)
  if (scope.size > 0) {
    st.held_files = [...new Set([...held, ...scope])];
  }

  try {
    const tmp = stateFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(st));
    renameSync(tmp, stateFile);
  } catch {
    /* never fail on state write */
  }

  if (msgs.length) {
    msgs.sort((a, b) => a[0] - b[0]);
    const [, , detector = "", pattern = ""] = msgs[0];
    // Subagents get no search-behaviour nudges (2026-12-05): their task comes from the parent, and in the JMRI
    // seed run (15 subagents, 107 nudges) none was followed, the checkpoint included. Only the co-change signal
    // (facts about an edit, not advice) still reaches them. A suppressed nudge is still logged, marked.
    const deliver = aid ? msgs.filter((m) => m[2] === "co-change") : msgs;
    logNudge(input.cwd, {
      session: sid, agent: aid || "main", detector, tool, pattern: String(pattern).slice(0, 200),
      suggestsKbSearch: /coldstart kb search/.test(msgs[0][1]), call: st.total,
      ...(deliver[0] === msgs[0] ? {} : { suppressed: true }),
    });
    if (!deliver.length) return null;
    if (deliver[0] !== msgs[0]) logNudge(input.cwd, { session: sid, agent: aid, detector: "co-change", tool, pattern: "", suggestsKbSearch: false, call: st.total });
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: deliver[0][1],
      },
    };
  }
  return null;
}
