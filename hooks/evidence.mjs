/**
 * evidence.mjs — per-file evidence records from a session transcript.
 *
 * The primitive under both the capture worklist and the (pending) trigger
 * score: for every repo file the session touched, WHAT KIND of contact was it?
 *
 *   edit     — Edit/Write/NotebookEdit (Edit's old_string proves content
 *              knowledge), or `sed -i`-style in-place bash edits
 *   read     — Read tool (any window), or a bash command whose JOB is to
 *              print file content (cat/head/tail/sed -n/awk/…)
 *   gs       — `coldstart gs <path>` (structure summary; skims count —
 *              the aim is file summaries)
 *   mention  — the path appeared anywhere else: grep/rg output, ls, mv,
 *              an argument to a script, a token in some command. NOT a read.
 *
 * DEFAULT-DENY: an unknown bash verb contributes at most a mention. A missed
 * read only drops a file from ONE worklist — it returns next session — while
 * a mention promoted to "read" pollutes every worklist. The asymmetry is why
 * this is winnable where the old deep-read gate (which FAST-EXITed whole
 * sessions on its false negatives) was not.
 *
 * Bash-derived evidence is confirmed against the tool_result: a command whose
 * result never arrived or errored (file not found, interrupt) contributes
 * nothing. Read/Edit tool calls are confirmed the same way.
 *
 * Pure parser: no fs writes, no coldstart CLI calls. Disk existence checks
 * for bash-derived path guesses are the only I/O.
 */

import { join, isAbsolute, relative, sep } from "node:path";
import { statSync } from "node:fs";

// Path-like tokens inside a shell command (same shape kb-elicit used):
// anything with an extension. Existence on disk is verified before a bash
// token becomes evidence — shell tokens are guesses.
// The leading alternatives also admit a Windows drive (`D:\src\a.ts`,
// `D:/src/a.ts`) and backslash separators; without them a Windows shell token
// either missed entirely or matched from after the colon, yielding a bogus
// "absolute" path. Both shapes are `mustExist`-gated, so a bad guess is dropped
// by the stat check rather than becoming false evidence.
// A leading `.` before a name is a dot-directory (`.github/…`, `.coldstart/notebook/notes/…`): a shell read of one
// counts like a Read-tool read of it does.
const BASH_PATH_RE = /(?:^|[\s"'`=(:;|])((?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/]|\.(?=[A-Za-z0-9_]))?[A-Za-z0-9_][A-Za-z0-9_.\\/-]*\.[A-Za-z0-9]{1,8})(?=$|[\s"'`):;,|>])/g;

export const TIER = { mention: 0, gs: 1, read: 2, edit: 3 };

// Verbs whose job is printing file content. Everything not listed here is a
// mention — including grep/rg (matched LINES are not the file) and
// interpreter invocations (`node x.js` runs a file, it doesn't read one).
const READ_VERBS = new Set([
  "cat", "head", "tail", "bat", "less", "more", "nl", "tac",
  // structured-file printers: same job, different format
  "jq", "yq", "xxd", "od", "strings",
]);

/**
 * Script-mediated reads — the gap the verb table structurally cannot close.
 *
 * Agents read files by running code, not just by running `cat`:
 *
 *   node -e 'JSON.parse(readFileSync("package-lock.json"))'
 *   python3 -c 'import json; json.load(open("tsconfig.json"))'
 *   ruby -e 'puts File.read("Gemfile")'
 *
 * The verb (`node`/`python3`/`ruby`) says nothing — the same verb also just
 * RUNS things. What identifies a read is the file-open call inside the script,
 * and with an inline-script flag that script body is sitting right there in the
 * command string, so we can read it without running anything.
 *
 * Two conditions, both required:
 *   INLINE_SCRIPT_RE — the source is IN this command (-e/-c/-p/--eval/heredoc),
 *                      so what we are about to pattern-match is the real body.
 *   READ_API_RE      — that body opens a file for reading, in ANY language.
 *
 * A script FILE (`node scripts/dump.mjs data.json`) stays a mention on purpose:
 * its body is not in the command, so claiming to know what it touched would be a
 * guess, and default-deny says a guess is a mention. Same asymmetry as the rest
 * of this file — a missed read costs one worklist entry, an invented read
 * pollutes every one.
 */
const INLINE_SCRIPT_RE =
  /(?:^|\s)(?:-(?:e|c|p|E|ne|pe|lne)\b|--eval\b|--exec\b|-m\s+json\.tool\b)|\bphp\s+-r\b|<<-?\s*(['"]?)[A-Za-z_][A-Za-z0-9_]*\1\s*$/m;

// "this code opens a file for reading" — one union across the languages an agent
// actually reaches for in a one-liner. Deliberately shallow: it matches the CALL,
// never tries to understand the program.
const READ_API_RE = new RegExp(
  [
    // JS / TS (node, bun, deno)
    "readFileSync", "readFile\\s*\\(", "createReadStream", "Bun\\.file", "Deno\\.readTextFile",
    // Python
    "\\bopen\\s*\\(", "\\.read_text\\b", "\\.readlines\\b", "json\\.load\\s*\\(",
    "yaml\\.safe_load\\s*\\(", "tomllib\\.load\\s*\\(", "csv\\.reader\\s*\\(", "read_csv\\s*\\(",
    // Ruby
    "File\\.(?:read|readlines|open|foreach)", "IO\\.(?:read|readlines)",
    // Go
    "os\\.ReadFile", "ioutil\\.ReadFile", "os\\.Open\\s*\\(",
    // PHP
    "file_get_contents", "\\bfopen\\s*\\(",
    // Java / Kotlin
    "Files\\.(?:readString|readAllLines|readAllBytes|lines)", "\\breadText\\s*\\(",
    // Perl / shell
    "\\bslurp\\b", "\\$\\(\\s*<",
  ].join("|"),
);

// The write twin: an inline script that WRITES is an edit, not a read. Without
// this, `node -e 'writeFileSync(...)'` would land in the read tier — content
// contact, but the wrong kind, and the capture worklist ranks edits above reads.
const WRITE_API_RE = new RegExp(
  [
    "writeFileSync", "appendFileSync", "writeFile\\s*\\(", "createWriteStream", "Deno\\.writeTextFile",
    // A mode string AFTER the first argument. The old `[^)]*['"][wax]` also matched
    // the first letter of the PATH, so open('assets/x.json') was reported as an edit.
    "\\b(?:f?open)\\s*\\([^,)]*,\\s*(?:mode\\s*=\\s*)?['\"][wax]", "\\.write_text\\b", "json\\.dump\\s*\\(",
    "File\\.write", "os\\.WriteFile", "ioutil\\.WriteFile", "file_put_contents",
    "Files\\.write", "\\bwriteText\\s*\\(",
  ].join("|"),
);

// A file-open call and the text after its opening paren. Detection (above) answers
// "is this a read"; inlineCalls answers "a read of WHAT, and is THIS call a write",
// and the two are deliberately separate: the nudge only needs the first, the capture
// worklist needs the second or it anchors notes to the wrong file.
const OPEN_CALL_RE =
  /(readFileSync|readFile|createReadStream|readTextFile|writeFileSync|appendFileSync|writeFile|writeTextFile|read_text|write_text|file_get_contents|file_put_contents|fopen|open|load|ReadFile|WriteFile|readString|readAllLines|readAllBytes|readText|writeText|File\.(?:read|readlines|write|foreach)|IO\.read)\s*\(\s*/g;
const WRITE_CALL_NAMES = /^(?:writeFileSync|appendFileSync|writeFile|writeTextFile|write_text|file_put_contents|WriteFile|writeText|File\.write)$/;

/** The file each open call in an inline script names, with that call's OWN tier.
 *
 *  The path is a quoted literal, OR a bare identifier resolved ONE hop to the last
 *  literal assignment before the call (`p='a.json'` then `open(p)`) — the shape
 *  newer models write, 38% of inline opens. That is data flow of a single
 *  assignment, not a guess. Loops, argv, f-strings, globs and reassignment from a
 *  computed value stay unattributed: silence is the safe failure.
 *
 *  Tier is per call, not per command: a script that reads a.json and writes b.json
 *  reads one and edits the other. */
function inlineCalls(body) {
  const out = [];
  for (const m of body.matchAll(OPEN_CALL_RE)) {
    const rest = body.slice(m.index + m[0].length);
    let path = null;
    let after = "";
    const lit = rest.match(/^(['"`])([^'"`\n]+)\1/);
    if (lit) {
      path = lit[2];
      after = rest.slice(lit[0].length);
    } else {
      const id = rest.match(/^([A-Za-z_]\w*)(?=\s*[,)])/);
      if (id) {
        const asg = new RegExp(`(?:^|[\\s;(,])(?:const |let |var )?${id[1]}\\s*=\\s*(['"\`])([^'"\`\\n]+)\\1`, "g");
        let last = null;
        for (const a of body.slice(0, m.index).matchAll(asg)) last = a;
        if (last) { path = last[2]; after = rest.slice(id[0].length); }
      }
    }
    if (!path || path.includes("${")) continue;
    const opensWithMode = m[1] === "open" || m[1] === "fopen";
    const mode = opensWithMode ? after.match(/^\s*,\s*(?:mode\s*=\s*)?(['"])([^'"]*)\1/) : null;
    const write = WRITE_CALL_NAMES.test(m[1]) || (mode !== null && /^[wax]/.test(mode[2]));
    out.push({ path, tier: write ? TIER.edit : TIER.read });
  }
  return out;
}

/** Files a shell fragment REDIRECTS into. `cat > x <<EOF` is a write even though
 *  its verb is a read verb, so this has to override the verb table — otherwise
 *  the same command is an edit to bashEditTargets and a read to the tiers. */
function redirectTargets(str) {
  const out = [];
  for (const m of String(str).matchAll(/(?:^|[^>&\d])>>?\s*(['"]?)([\w.~/-]*\.[A-Za-z0-9]{1,8})\1(?=$|[\s;&|)])/g)) {
    if (!/^\/dev\//.test(m[2])) out.push(m[2]);
  }
  for (const m of String(str).matchAll(/(?:^|[\s;&|])tee\s+(?:-a\s+)?(['"]?)([\w.~/-]*\.[A-Za-z0-9]{1,8})\1/g)) {
    if (!/^\/dev\//.test(m[2])) out.push(m[2]);
  }
  return out;
}

/** Tier for a segment whose script body is inline: edit > read > (no claim). */
function inlineScriptTier(seg) {
  if (!INLINE_SCRIPT_RE.test(seg)) return null;
  if (WRITE_API_RE.test(seg)) return TIER.edit;
  if (READ_API_RE.test(seg)) return TIER.read;
  return null;
}


/**
 * Tool inputs and shell tokens → a forward-slash repo-relative path, or "" for
 * anything outside the repo.
 *
 * This was POSIX-only (`s.startsWith("/")` + a `root + "/"` prefix slice). On
 * Windows a tool input is `D:\repo\src\a.ts`, which failed the `/` test, fell
 * through to the relative branch, and was returned VERBATIM as if it were
 * already repo-relative — so it matched no repo file and every session on
 * Windows collected zero evidence. Silent: capture just never had anything to
 * work with. `isAbsolute`/`relative` handle both platforms, both separators,
 * and the Windows cross-drive case (where `relative` returns an absolute path).
 */
function normRel(root, p) {
  const s = String(p || "").trim();
  if (!s) return "";
  if (isAbsolute(s)) {
    if (!root) return "";
    const rel = relative(root, s);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "";
    return rel.split(sep).join("/");
  }
  return s.replace(/^\.[\\/]/, "").split(sep).join("/");
}

// Split a compound command into simple segments and classify each segment's
// path tokens by its leading verb. Best-effort shell reading — anything the
// parse can't place stays a mention.
function classifyBash(cmd) {
  const out = []; // [{rel-candidate, tier}]
  const whole = String(cmd);
  // coldstart gs is cross-segment-safe to grab globally
  for (const g of whole.matchAll(/coldstart\s+gs\s+(\S+)/g)) {
    out.push({ token: g[1], tier: TIER.gs });
  }
  // Inline scripts are classified BEFORE the segment split, and short-circuit it.
  // A script body is full of `;` and `|` that are JS/Python/Ruby syntax, not shell
  // operators — splitting on them shatters one read into fragments whose leading
  // "verb" is a language keyword, and the fragment holding the path stops being
  // the fragment holding `readFileSync`. So: decide the tier from the WHOLE
  // command, apply it to every path token, and never split.
  const scriptTier = inlineScriptTier(whole);
  if (scriptTier !== null) {
    // ATTRIBUTE ONLY THE CALL'S OWN ARGUMENT. Measured on 2961 local transcripts:
    // of the inline read commands that name a literal path, 50.6% ALSO carry
    // unrelated path tokens (2801 surplus tokens) — an output file, a script
    // being invoked, a path in an adjacent `&&` clause. Tiering the whole
    // command would promote every one of them to "read", which is precisely the
    // mention-promoted-to-read pollution this file's header warns about.
    // A path from argv, a loop or a glob targets nothing we can name, so it
    // attributes nothing — correct, not a gap. A variable holding a literal IS
    // nameable; inlineCalls resolves that one hop.
    const calls = inlineCalls(whole).slice(0, 12);
    const targets = calls.map((c) => c.path);
    for (const c of calls) out.push({ token: c.path, tier: c.tier });
    let sn = 0;
    for (const m of whole.matchAll(BASH_PATH_RE)) {
      if (++sn > 12) break;
      if (!targets.some((t) => t === m[1] || t.endsWith(m[1]) || m[1].endsWith(t))) {
        out.push({ token: m[1], tier: TIER.mention });
      }
    }
    return out;
  }
  const segments = whole.split(/\|\||&&|;|\|/);
  for (const seg of segments) {
    // strip leading env assignments (FOO=1 cmd …) and sudo/command wrappers
    const words = seg.trim().split(/\s+/);
    let vi = 0;
    while (vi < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[vi]) || words[vi] === "sudo" || words[vi] === "command")) vi++;
    const verb = (words[vi] || "").replace(/^.*\//, ""); // basename of the verb
    let tier = TIER.mention;
    if (READ_VERBS.has(verb)) tier = TIER.read;
    else if (verb === "sed") tier = /(^|\s)-i\b/.test(seg) ? TIER.edit : TIER.read; // sed -n '1,80p' = windowed read; sed -i = in-place edit
    else if (verb === "awk") tier = TIER.read;
    const written = new Set(redirectTargets(seg));
    let n = 0;
    for (const m of seg.matchAll(BASH_PATH_RE)) {
      if (++n > 12) break; // a single huge command must not dominate
      out.push({ token: m[1], tier: written.has(m[1]) ? TIER.edit : tier });
    }
  }
  return out;
}

// Shared per-file record collector — the same record shape for every host walker.
function makeCollector(root) {
  const evidence = new Map();
  const state = { ordinal: 0 };
  const commit = (rel, tier, mustExist) => {
    if (!rel || rel.startsWith(".coldstart/") || rel.includes("..")) return;
    if (mustExist) {
      try { if (!statSync(join(root, rel)).isFile()) return; } catch { return; }
    }
    let rec = evidence.get(rel);
    if (!rec) {
      rec = { reads: 0, edits: 0, gs: 0, mentions: 0, events: 0, firstEvent: state.ordinal, lastEvent: state.ordinal };
      evidence.set(rel, rec);
    }
    if (tier === TIER.edit) rec.edits++;
    else if (tier === TIER.read) rec.reads++;
    else if (tier === TIER.gs) rec.gs++;
    else rec.mentions++;
    rec.events++;
    rec.lastEvent = state.ordinal;
  };
  return { evidence, state, commit };
}

/**
 * extractEvidence(transcriptText, root) → Map<relPath, record>
 * record = { reads, edits, gs, mentions, events, firstEvent, lastEvent }
 *   events/firstEvent/lastEvent are tool-call ordinals (for retouch ranking).
 * Worklist eligibility = reads + edits + gs > 0 (contentRead); mentions never qualify.
 */
export function extractEvidence(transcriptText, root) {
  const { evidence, state, commit } = makeCollector(root);
  const pending = new Map(); // tool_use_id → [{rel, tier, mustExist}]

  for (const line of transcriptText.split("\n")) {
    if (!line.trim() || line[0] !== "{") continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }

    if (rec.type === "assistant") {
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || b.type !== "tool_use") continue;
        const inp = b.input || {};
        const claims = [];
        if (b.name === "Read") {
          claims.push({ rel: normRel(root, inp.file_path), tier: TIER.read, mustExist: false });
        } else if (b.name === "Edit" || b.name === "Write" || b.name === "NotebookEdit" || b.name === "MultiEdit") {
          claims.push({ rel: normRel(root, inp.file_path || inp.notebook_path), tier: TIER.edit, mustExist: false });
        } else if (b.name === "Bash") {
          for (const c of classifyBash(String(inp.command || ""))) {
            claims.push({ rel: normRel(root, c.token), tier: c.tier, mustExist: true });
          }
        } else if (b.name === "Grep" || b.name === "Glob") {
          // native search tools: results are matches, not reads
          const p = inp.path ? normRel(root, inp.path) : "";
          if (p) claims.push({ rel: p, tier: TIER.mention, mustExist: true });
        }
        const kept = claims.filter((c) => c.rel);
        if (kept.length) pending.set(b.id, kept);
      }
    } else if (rec.type === "user") {
      const content = rec.message?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || b.type !== "tool_result" || !pending.has(b.tool_use_id)) continue;
        const claims = pending.get(b.tool_use_id);
        pending.delete(b.tool_use_id);
        if (b.is_error === true) continue; // errored call: the content never arrived
        state.ordinal++;
        for (const c of claims) commit(c.rel, c.tier, c.mustExist);
      }
    }
  }
  return evidence;
}

/**
 * extractCursorEvidence(transcriptText, root) — Cursor conversation JSONL.
 *
 * Records: {role:"assistant", message:{content:[{type:"tool_use", name, input}]}}
 * with Claude-shaped tool names (Read/Shell/Grep/Glob/Write/Edit — verified on
 * real transcripts 2026-07-17). Cursor's transcript carries NO tool_result
 * records, so result confirmation is impossible on this host; the compensating
 * control is a mustExist stat-check on EVERY claim (not just bash tokens) —
 * a Read of a path that isn't a file on disk contributes nothing.
 */
export function extractCursorEvidence(transcriptText, root) {
  const { evidence, state, commit } = makeCollector(root);
  for (const line of transcriptText.split("\n")) {
    if (!line.trim() || line[0] !== "{") continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const content = rec.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== "tool_use") continue;
      state.ordinal++;
      for (const c of cursorToolClaims(b, root)) commit(c.rel, c.tier, c.mustExist);
    }
  }
  return evidence;
}

/**
 * cursorToolClaims(toolUseBlock, root) → [{rel, tier, mustExist}] — what one Cursor tool_use block touched. Shared by
 * the capture walker above and session-facts.mjs (recall's per-note facts). `rel` may be under `.coldstart/` (a note
 * file); the capture collector drops those, session facts wants them.
 */
export function cursorToolClaims(b, root) {
  const inp = b?.input || {};
  const out = [];
  if (b?.name === "Read") {
    out.push({ rel: normRel(root, inp.path || inp.file_path), tier: TIER.read, mustExist: true });
  } else if (b?.name === "Edit" || b?.name === "Write" || b?.name === "MultiEdit" || b?.name === "SearchReplace") {
    // On edits mustExist stays true: Cursor supplies no results, and a
    // Write that never landed should not anchor a note. A genuinely new
    // file exists on disk by the time the Stop hook runs.
    out.push({ rel: normRel(root, inp.path || inp.file_path), tier: TIER.edit, mustExist: true });
  } else if (b?.name === "Shell" || b?.name === "Bash") {
    for (const c of classifyBash(String(inp.command || ""))) out.push({ rel: normRel(root, c.token), tier: c.tier, mustExist: true });
  } else if (b?.name === "Grep" || b?.name === "Glob") {
    const p = inp.path ? normRel(root, inp.path) : "";
    if (p) out.push({ rel: p, tier: TIER.mention, mustExist: true }); // search hits are not reads
  }
  return out.filter((c) => c.rel);
}

// Codex embeds shell invocations inside a JS tool script:
//   tools.exec_command({"cmd":"<shell>", ...})
// The script is agent-authored JS, so the key appears both quoted ("cmd":) and
// unquoted (cmd:) across rollouts — accept either. Values are JSON-escaped.
function codexCmdStrings(input) {
  const out = [];
  for (const m of String(input).matchAll(/(?:"cmd"|\bcmd)\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    try { out.push(JSON.parse(`"${m[1]}"`)); } catch { /* bad escape: skip */ }
  }
  return out;
}

/**
 * extractCodexEvidence(transcriptText, root) — Codex rollout JSONL.
 *
 * Records: {type:"response_item", payload:{type:"custom_tool_call"|"function_call",
 * name, call_id, input|arguments}} paired with *_output payloads by call_id —
 * so Codex evidence IS result-confirmed, like Claude's. Tool surface (verified
 * on real rollouts 2026-07-17): name "exec" wraps shell commands in a JS
 * script (classifyBash over each extracted "cmd"); "apply_patch" carries
 * `*** Update/Add File:` headers (edit tier). Anything else: default-deny —
 * its path tokens are at most mentions.
 */
export function extractCodexEvidence(transcriptText, root) {
  const { evidence, state, commit } = makeCollector(root);
  const pending = new Map(); // call_id → [{rel, tier, mustExist}]
  for (const line of transcriptText.split("\n")) {
    if (!line.trim() || line[0] !== "{") continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== "response_item") continue;
    const p = rec.payload || {};
    if (p.type === "custom_tool_call" || p.type === "function_call") {
      const kept = codexToolClaims(p, root);
      if (kept.length && p.call_id) pending.set(p.call_id, kept);
    } else if (p.type === "custom_tool_call_output" || p.type === "function_call_output") {
      const claims = pending.get(p.call_id);
      if (!claims) continue;
      pending.delete(p.call_id);
      state.ordinal++;
      for (const c of claims) commit(c.rel, c.tier, c.mustExist);
    }
  }
  return evidence;
}

/**
 * codexToolClaims(payload, root) → [{rel, tier, mustExist}] — what one Codex custom_tool_call / function_call payload
 * touched. Shared by the capture walker above and session-facts.mjs (recall's per-note facts); like
 * cursorToolClaims, `rel` may be under `.coldstart/`.
 */
export function codexToolClaims(p, root) {
  const input = typeof p.input === "string" ? p.input
    : typeof p.arguments === "string" ? p.arguments
    : JSON.stringify(p.input ?? p.arguments ?? "");
  const claims = [];
  if (p.name === "apply_patch" || /^\s*\*\*\* (?:Begin Patch|Update File|Add File)/m.test(input)) {
    for (const m of input.matchAll(/\*\*\* (?:Update|Add) File:\s*([^\n\\"]+)/g)) {
      claims.push({ rel: normRel(root, m[1].trim()), tier: TIER.edit, mustExist: true });
    }
  } else {
    const cmds = codexCmdStrings(input);
    if (cmds.length) {
      for (const cmd of cmds) {
        for (const c of classifyBash(cmd)) claims.push({ rel: normRel(root, c.token), tier: c.tier, mustExist: true });
      }
    } else {
      // Unknown tool: default-deny — a `coldstart gs` stays gs (explicit
      // signature), every other path token is a mention at most.
      for (const c of classifyBash(input)) claims.push({ rel: normRel(root, c.token), tier: c.tier === TIER.gs ? TIER.gs : TIER.mention, mustExist: true });
    }
  }
  return claims.filter((c) => c.rel);
}

/** Files eligible for the capture worklist: actual content contact only. */
export function contentReadFiles(evidence) {
  return [...evidence.entries()]
    .filter(([, r]) => r.reads + r.edits + r.gs > 0)
    .sort((a, b) => (b[1].edits - a[1].edits) || (b[1].events - a[1].events))
    .map(([rel]) => rel);
}

/**
 * segmentStats(text) — synthesis detection for a transcript slice (the lines
 * since the previous Stop). A synthesis turn is prose-heavy and tool-light:
 * the agent is explaining/summarizing, which counts as an ACTIVE stop for the
 * trigger even though it touched no new files.
 */
export function segmentStats(text) {
  let toolCalls = 0;
  let textBytes = 0;
  for (const line of text.split("\n")) {
    if (!line.trim() || line[0] !== "{") continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== "assistant") continue;
    for (const b of rec.message?.content || []) {
      if (!b) continue;
      if (b.type === "tool_use") toolCalls++;
      else if (b.type === "text") textBytes += String(b.text || "").length;
    }
  }
  return { toolCalls, textBytes, synthesis: textBytes >= 1500 && toolCalls <= 2 };
}

/** segmentStats for a Cursor transcript slice (assistant text vs tool_use items). */
export function segmentStatsCursor(text) {
  let toolCalls = 0;
  let textBytes = 0;
  for (const line of text.split("\n")) {
    if (!line.trim() || line[0] !== "{") continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.role !== "assistant") continue;
    for (const b of rec.message?.content || []) {
      if (!b) continue;
      if (b.type === "tool_use") toolCalls++;
      else if (b.type === "text") textBytes += String(b.text || "").length;
    }
  }
  return { toolCalls, textBytes, synthesis: textBytes >= 1500 && toolCalls <= 2 };
}


/**
 * bashContentRead(cmd) — did this shell command put FILE CONTENT in front of the
 * agent? The nudge handlers' question, answered by the same table capture uses,
 * so the two surfaces can never drift on what counts as reading a file.
 *
 * True for `cat`/`head`/`sed -n`/`jq` and for an inline script that opens a
 * file (any language). False for grep/rg/ls/find — matched lines and names are
 * not the file. Path tokens are NOT stat-checked here: the nudge only needs to
 * know the command's JOB was reading, and it has no root to check against.
 */
export function bashContentRead(cmd) {
  // Intent, not attribution. classifyBash deliberately attributes NOTHING when a
  // script's path is computed (`open(sys.argv[1])`) — there is no file to name.
  // The agent still had content in front of it, which is all the spiral detector
  // asks, so inline-script intent counts here even when it anchors no path.
  if (inlineScriptTier(String(cmd)) !== null) return true;
  return classifyBash(cmd).some((c) => c.tier === TIER.read || c.tier === TIER.edit);
}

/**
 * bashEditTargets(cmd) — the repo files this shell command WRITES.
 *
 * The write-side twin of bashContentRead, and it exists for the same reason:
 * an agent told to "make file changes with sed, heredocs, or short scripts"
 * edits without ever touching Edit/Write, so anything gated on tool NAMES sees
 * nothing at all. Returns raw tokens; the caller normalizes and filters.
 *
 * Three shapes, because they are what agents actually use:
 *   sed -i / inline script writes  — already tiered by classifyBash
 *   > file, >> file                — redirection, the single most common form
 *   tee file                       — the pipe-friendly variant
 *
 * NOT covered, on purpose: a redirect whose target is computed (`> "$out"`) or
 * a script FILE that writes (body invisible). Same default-deny as the read side.
 */
const EDITABLE_EXT_RE =
  /\.(?:tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|php|cs|astro|vue|svelte|css|scss|html?|md|ya?ml|toml|json|sh|sql)$/;

export function bashEditTargets(cmd) {
  const whole = String(cmd || "");
  const out = new Set();
  for (const c of classifyBash(whole)) if (c.tier === TIER.edit) out.add(c.token);
  for (const t of redirectTargets(whole)) out.add(t);
  // A write whose path is COMPUTED (`writeFileSync(f, s)` after `const f = …`)
  // attributes nothing. Inferring it from "the one source path mentioned in the
  // script" was measured and dropped: the deterministic rules above already
  // catch 89.2% of real shell writes and that guess added 5.8%, in exchange for
  // being able to claim an edit to a file the script only READ. Silence is the
  // safe failure for a nudge; a wrong file name is not.
  return [...out];
}
