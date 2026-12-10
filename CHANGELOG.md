# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- The keeper saves only the parts of the index cache that changed. After an edit on a large repo (16k-file JMRI)
  a save rewrites 3-8 of 69 cache files instead of all of them, and takes about half the CPU (2.0 s -> 1.0 s).
  Every save still checks the whole index against what is on disk, so the cache always matches the keeper's
  index. The cache format changes, so each repo's index is rebuilt once after upgrading.

## [3.1.0] - 2026-12-06

### Changed
- `find` ranks in a native Rust module instead of TypeScript plus ripgrep/git grep. Same results (checked file by
  file against the old ranker), roughly twice as fast on a large repo (16k-file JMRI: 725 -> 375 ms per lookup).
  The module is prebuilt for macOS (arm64, x64), Linux (x64, arm64; glibc and musl) and Windows (x64, arm64) and
  ships inside the package, so the download is larger (about 18 MB). On any other platform `find` reports that the
  native module did not load; there is no slower fallback any more.
- Prompt-time recall on a large repo is much faster on the first prompt of a session (JMRI: 1.75 s -> 0.75 s,
  identical output). The ranking starts while the index loads, and the embedder requests no longer wait for it.
- The first prompt of a session always shows the most relevant files, even when no note matches; notes are held
  to a stricter bar there. Markdown files are left out of that file list.
- Subagents no longer get search nudges or the notebook capture prompt.

### Fixed
- After a commit that changed no working-tree file (including every notebook-only commit), `find`, `gs` and
  recall waited 12 s and then served the previous index. The keeper now follows git HEAD.
- Hook replies could arrive cut off on macOS when they were larger than the pipe buffer, so the host dropped them.
- A regex in the nudge hooks could take seconds on very long tool output.

## [3.0.1] - 2026-11-30

### Fixed
- The Stop hook no longer blocks with a "Notebook capture point" just because you switched branches or pulled
  (often in another terminal). Only a commit since the last stop counts as a task boundary now.
- The embedder daemon drops the registration of a repo whose folder was deleted, instead of reconciling it on every
  start and embedding it from its leftover index cache.
- An interrupted model download could resume one chunk over size; it now waits for the partial file to close first.
- On Windows, reading vectors while the daemon compacts the store could throw (a "delete pending" segment fails with
  EPERM/EACCES/EBUSY); it is now treated like a missing segment and the manifest is re-read.

## [3.0.0] - 2026-11-30

coldstart now orients the agent before it starts digging: matching notes and files at the prompt,
nudges while it works, and a skill that seeds a fresh notebook. **After upgrading, re-run
`coldstart init` in each repo**: it wires the new hooks, writes the seed skill, updates the agent
guidance, and asks whether to install the local embedding model. On Codex, trust the changed hooks
in a terminal `codex` session, or Codex skips them silently.

### Added
- **`/seed-notes` skill** (`$seed-notes` on Codex). A one-time multi-agent run that maps the
  repo's main mechanisms and writes the first notes: file notes for the files that matter, flows
  for how they connect, and an overview. A final pass re-checks every "always", "only" and
  default claim against the code. `init` writes it to `.claude/skills/seed-notes/` (Claude Code),
  `.agents/skills/seed-notes/` (Codex) and `.cursor/commands/seed-notes.md` (Cursor); `unwire`
  removes it. Seeding a large codebase can cost quite a lot of tokens, so the agent asks before
  starting unless you asked for the seed yourself.
- **`kb search` answers questions.** `coldstart kb search "<question>"` (and MCP `kb_search`)
  returns the matching notes, then the code files ranked for the question with what each defines.
  Bare names still work, but `find` is the sharper tool for them.
- **An optional local embedding model.** `coldstart init` asks whether to install it
  (`--embedder` / `--no-embedder` answer without asking; the setting applies to every repo on the
  machine). It ranks notes by meaning and re-orders the top of `find`'s file list for questions
  phrased in words. It embeds one line per file (the path and the names the file declares), never
  file bodies or vendored code, and runs in a background process on your machine. No LLM calls,
  no API key. Without it, everything falls back to keyword matching with the same output.
- **`coldstart embed status`** lists every repo the embedding model has worked on, with the
  current project first and marked.

### Changed
- **Prompt-time recall picks one of three moves per prompt**, the same on every host:
  **show** matching notes (and, with the embedding model, files) on the first prompt of a
  session, after a compaction, or on a new topic; **hint** with one line pointing at
  `kb search` on a follow-up that matches an unseen note; stay **silent** on a short
  continuation. This replaces the learned gate. Notes the agent already has (shown, opened or
  written this session) are skipped. Every decision is logged to `.metrics/recall-log.jsonl`.
- **Recall reads its per-note facts from Codex and Cursor transcripts too**, not only Claude
  Code's.
- **The search-spiral nudge suggests a `kb search` question** when the embedding model is
  installed.
- **Hook messages name the surface your repo uses** (CLI commands or MCP tools), recorded by
  `init` in `.coldstart/surface.json`.
- **`/capture-notes` and `/repair-notes` are user-only on Claude Code**
  (`disable-model-invocation`), so they no longer take up the agent's context.

### Fixed
- **Cursor ran every coldstart hook twice**, because it also executes `.claude/settings.json`
  hooks. The Claude hooks now step aside when Cursor calls them, and Cursor compaction reaches
  recall.
- **Notes written on a machine without the embedding model never reached it.** `kb write` now
  notifies the background embedder without needing the opt-in, and an edited note or file
  reuses its last vector until the new one is ready.
- **`coldstart embed status` never marked the current project on Windows.**
- **`find` was slow on large repos, so prompt-time file injection timed out there.** The body
  search ran one repo-wide ripgrep per query term, four at a time, and those parallel scans slowed
  each other down badly on a big checkout: a 13-term query took about 10 s on a 16k-file Java repo,
  past the injection hook's 4 s limit, so nothing was injected. `find` now runs one ripgrep pass
  carrying every term, then checks each matching file once. Results are unchanged (verified by
  comparing every file's matched terms before and after on 1,700+ real queries across four repos);
  the same query now takes about 2 s. `COLDSTART_FIND_SCAN=perterm` restores the old behaviour.
- **Notebook recall never re-showed a note after the conversation was compacted.** Recall skips
  notes a session has already been shown, and was meant to forget them on compaction, but it
  detected compaction by the transcript file shrinking. Claude Code transcripts only ever grow,
  so the reset never fired and shown notes stayed hidden for 24 hours. Each host's own
  compaction hook now clears it: Claude Code `PreCompact`, Codex `PostCompact`, Cursor
  `preCompact`. **Re-run `coldstart init` to wire the new hook.** On Codex, trust the new hook
  in a terminal `codex` session, or Codex skips it silently.
- **Recall injected notes the agent had just written itself.** Notes written this session
  (`kb write --session`) now count as already shown until the next compaction.

## [2.4.0] - 2026-11-09

2.3.5 was tagged on GitHub but never reached npm (the publish failed on an expired token), so
its fixes, listed under 2.3.5 below, ship to npm users for the first time in this release.

### Fixed
- **One file that hung the parser broke coldstart for the whole repo.** Every `find` waited
  180 s and returned nothing, the keeper sat at 100% CPU forever, `coldstart restart` hung again
  on the same file, and the no-keeper fallback hung with no limit. Each file's parse now runs
  under a 5 s limit (`COLDSTART_PARSE_TIMEOUT_MS` overrides it). A file that hits it is indexed
  by path only, logged, shown by `status` as a `parse-timeout` repair, and retried only when it
  changes. The limit works even while the event loop is blocked, because Node checks it from a
  separate thread. (#184)
- **A regex that backtracks out of control no longer costs the file its index entry.** Every
  coldstart process and hook now turns on V8's linear-time regex fallback, so such a regex is
  re-run in milliseconds with the same answer and the file is fully indexed. The two indexing
  hangs reported so far were both of this kind. Index output is identical with the fallback on
  or off, at the same speed. Regexes the linear engine can't run (backreferences, lookarounds)
  still rely on the 5 s limit. (#184)
- **The repeated-search nudge's state on Windows** was written to a literal `/tmp`, which
  doesn't exist there, so the nudge never fired on Windows. It now uses the
  system temp directory. (#183)

### Changed
- **`kb search` ranks with BM25** over a note's title, prose and anchors, with identifiers split
  into words (camelCase, snake_case, paths). In a local eval of 80 real prompts it found the
  right note first 17 times out of 36, up from 10. (#182)
- **Notes surfaced at the start of a turn** now show up to 3 notes, and only when the top one
  clearly beats the runner-up. Otherwise nothing is shown. Notebooks under 30 notes always show.
  In the same eval the right note was shown 17 times out of 36 (up from 8), and nothing was shown
  correctly 27 times out of 44 (up from 19). (#182)
- **Notes no longer carry search aliases.** Search never reads them, so the capture prompt no
  longer asks for them, and aliases in older notes are ignored when a note is rebuilt. Nothing in
  your notebook history is rewritten. A note whose title was replaced is no longer found by its
  old title. (#183)

### Removed
- `coldstart kb repair-aliases`, the `kb_repair_aliases` MCP tool and the `/repair-aliases`
  command. `coldstart init` deletes the command files it wrote earlier. (#183)

## [2.3.5] - 2026-10-29 (not published to npm)

### Fixed
- **The first index build hung forever on a Ruby file with an email-validation regex.** The
  scanner that finds quoted strings in every file read a backslash as either an escape or a plain
  character, so a quote that never closed, followed by n backslashes, cost about 2^n steps. A
  validation regex in a Ruby config file had a `'` inside a character class followed by dozens of
  `\x..` escapes, and the keeper sat at 100% CPU on that one line. A backslash can now only start an escape pair, so the scan is linear. Side effect: a
  string ending in a lone backslash (`'C:\'`) is no longer treated as a string.
- **The same class of bug in two more places**, found by the new check below and fixed before
  anyone hit them: the Vue/Svelte/Astro `<script>` extractor was cubic on a file full of unclosed
  `<script ` tags (1.5 s at 20 KB, effectively forever at the 1 MB file cap; now a linear scan
  matching exactly the same tags), and the nudge hooks' grep detector was exponential in the
  number of `--flags` in a shell command (now linear, same matches).

### Added
- **A build-time check for runaway regexes.** `tests/regex-safety.test.ts` runs every regex
  literal in `src/` and `hooks/` through the [recheck](https://makenowjust-labs.github.io/recheck/)
  analyser. An exponential or cubic-or-worse regex fails the build with an example input that
  triggers it; a quadratic one must stay under a time budget on that input at 20 KB. It would have
  caught both indexing hangs so far before release.
- **Indexing progress in `coldstart init` and `coldstart status`.** `init` now prints
  `parsing 4,000 / 12,512 (31%) · <file> · 41s` every 5 s instead of only the elapsed time, and
  adds `(slow: 12s on this file)` once one file has taken over 10 s, so a hang is named while you
  are still watching. `status` shows the same count, and after a crash it shows how far the build
  got.

## [2.3.4] - 2026-09-29

### Fixed
- **Files an agent edited with an inline script were invisible to the edit tracking.** Newer
  models often write `p='x.json'` on one line and `open(p, 'w')` on the next instead of putting
  the path inside the call. The hooks only recognised a literal path inside the call itself, so
  such an edit was treated as touching a computed path and claimed nothing: no capture evidence,
  and no co-change nudge for the files that usually change with it. A variable that holds a
  literal is now followed one step back to its last assignment, and each open call in a script is
  judged on its own, so a script that reads one file and writes another marks each correctly.
  Loops, `sys.argv` and built-up paths still claim nothing, on purpose. (#176, #177)
- **A read-only open was reported as an edit when the file name began with `w`, `a` or `x`.**
  The write check matched the quote plus the first letter of the path, so
  `open('app.json')` looked like mode `'a'`. It now looks only at the mode string after the first
  argument. (#177)
- **Nested Java generics broke same-package edges.** `Repo extends Base<Map<K, V>>` had its
  generics stripped only one level deep, leaving a stray `>` in the recorded parent name so it
  never resolved to a file. Stripping now repeats until nothing is left, which also removes junk
  names from the unresolved count. On kafka this added 153 edges; jmri gained 1. (#178)
- **Quotes were not escaped in the notebook viewer's `esc()`**, so a note title or path
  containing `"` or `'` could break out of an HTML attribute. (#178)
- **A Vue/Svelte `<script>` block closed with `</script >` or `</script bar>` was not recognised**
  as ended, so the rest of the file was read as script. HTML allows whitespace and attributes in
  an end tag; extraction now does too. (#178)

### Changed
- **Graph viewer search matches across separators and works from the keyboard.** A query like
  `kb elicit` now finds `kb-elicit.mjs` (hyphen, underscore, dot and slash count as spaces), and
  the arrow keys move a highlighted result that Enter picks instead of always taking the first.
  (#175)

## [2.3.3] - 2026-09-19

### Fixed
- **A single prompt that ran the agent through a lot of turns was captured as nothing at all.**
  The task would finish, you would run `/capture-notes`, and it would tell you it was never asked
  to write anything up, even though the agent had just read and edited a pile of files. The
  capture hook keeps a marker in the OS temp directory holding how far it has read into the
  conversation transcript, so each stop only processes new lines. Temp gets swept every few days
  and the transcript does not, so a session picked back up across days keeps losing that offset
  while the full history stays on disk. The guard for that read "transcript over 400 lines" as
  "already accounted for", jumped the offset to the end of the file and recorded nothing. Line
  count cannot answer that question. Every tool call writes a couple of transcript lines, so an
  ordinary busy session crosses 400 in one sitting, and 62 of 121 transcripts in this repo are
  over that line. The result was that long tasks got mistaken for stale history and everything
  they touched was dropped. Measured footprint before the fix: 24 discards across 8 sessions, all
  spanning 5 to 11 days of calendar time, one of them hit six separate times. The hook now asks
  the durable record instead of guessing from size. `capture.jsonl` lives in the repo, is append
  only, and stamps every fire with a session id and timestamp, so it survives the sweep that eats
  the marker. When the marker is missing it finds the newest fire for that session, finds the
  first transcript line stamped after it, and resumes there: everything before that point was
  already put in front of the agent, everything after it never was. Fire events only, since a stop
  that merely processed evidence banked it in the marker that just got swept. Both unknowns fail
  towards replay rather than skipping, so a session with no fire on record replays in full however
  large, and so does one whose boundary cannot be placed. Costs 0.6ms to read the record plus 25ms
  to find the line on the largest transcript here (39k lines, 126MB), and it skips roughly 25k
  already-offered lines, so it does less work than the replay it replaces. (#173)

## [2.3.2] - 2026-09-01

### Fixed
- **An index build could hang forever on a single file, with no error and no way to tell which
  file.** The shape gate that decides whether a token looks like an identifier used a
  catastrophic-backtracking regex: a quantified group wrapped in a trailing `+`. Feed it one
  long mixed-case run that ends up failing the match and the engine explores exponentially many
  ways to split it before concluding no-match. Growth measured at 2× per 2 characters — 46
  characters takes 41ms, 66 takes about 42 seconds, and roughly 90 takes longer than anyone will
  wait. The trigger is narrower than it looks and explains why it surfaced in real fixtures: the
  token scanner accepts `_` but the camelCase pattern does not, so only a mixed-case run
  *containing an underscore* can fail this way — base64url blobs and JWT signatures exactly. A
  pure alphanumeric camelCase run matches quickly and is harmless. Content-token extraction runs
  on every file in every language, so the language of the repo was never the point. The keeper
  span at 100% CPU holding its lock, the log stopped after `Parsing files...`, `init` blocked for
  its full 180s, and killing the process was the only recovery — after which the next build hit
  the same file and hung identically. The four shape patterns are now written without nested
  quantifiers, with a token-length cap as a second line of defence. Verified equivalent to the old
  patterns across 400,018 randomly generated tokens plus the existing corpus: zero disagreements. (#165)
- **`coldstart status` reported work that had stopped long ago.** A keeper killed mid-rebuild
  leaves its `inProgress` stamp on disk. Readers are supposed to check the recorded pid is alive
  before believing it — `waitForCacheHead` did, `status` did not — so a killed keeper showed
  `IN PROGRESS: rebuild` forever. Since killing the keeper was the only way out of the hang above,
  the one command you would reach for while diagnosing it was guaranteed to mislead you. (#165)

### Added
- **A build that gets stuck now tells you which file it got stuck on.** The failure this addresses
  blocks the event loop completely, which rules out every usual approach: a watchdog timer, a
  progress interval, a signal handler and any async write are all structurally unable to run once
  the spin starts. So the indexer writes what it is about to do *before* doing it, synchronously,
  and clears the record on clean completion — which means a record that outlives its own process
  is itself the diagnosis. `coldstart status` now prints `working on: parse <file>` while a build
  is running, and `LAST SEEN: PID <n> died during parse <file>` when the process that wrote it is
  gone. The next keeper repeats it as a warning at startup and appends `died-in-progress` to
  `repair.jsonl`, because startup is the last moment that evidence exists before the next build
  overwrites it. The record is written per file rather than per batch: measured at 86ms across a
  2000-file build, under 3% of a build that takes seconds, in exchange for the exact path instead
  of a 100-file window to bisect by hand. (#165)

If you were hit by the hang, upgrading is not always enough on its own — a cache directory left
half-written by a stuck build can persist. Removing `~/.coldstart` and re-running any `coldstart
find` rebuilds it from scratch.

## [2.3.1] - 2026-08-26

### Added
- **The files that move with the one you're editing are now surfaced as you edit, without being
  asked for.** `gs` has shown an "Edited together" section since 2.3.0, but it only reached agents
  that ran `gs` before editing — and they mostly don't. This delivers the same signal at the moment
  an edit lands. Three rules keep it quiet: the list of files in play clears on every new user
  message (a new prompt is a new task; there is deliberately no time-based expiry, because an
  unattended run can edit for hours without a prompt and a session survives a resume days later),
  nothing fires until a second distinct file is edited, and no file is ever named twice. Uncapped,
  this measured 1.07 fires per session with 34% of sessions silent. The gate is looser than the one
  `gs` renders on purpose: "what am I forgetting" is a recall question, not a precision one. It is
  labelled a habit rather than a dependency, so nobody goes hunting for an import that isn't there.
  Needs no re-run of `init` on any host. (#161)

### Fixed
- **Every coldstart hook was silently dead on Windows.** `init` wrote hook commands as an unquoted
  path, and the hosts hand that string to a POSIX shell even on Windows, which eats backslashes —
  so `node C:\Users\...\find-nudge.mjs` became a path that resolved nowhere. Hooks fail open by
  design, so nothing ever surfaced it: the CLI kept working perfectly while the entire nudge,
  preguard, recall and capture layer was absent. Counted from real transcripts on one repo, 5,555
  hook invocations produced 5,555 module-not-found errors across 14 sessions. The notebook was
  still being written and simply never recalled. Paths are now quoted at every site, which also
  fixes install directories containing spaces on **every** platform. Existing installs need one
  `coldstart init` re-run to pick this up. (#158)
- **A second, deeper class of Windows failure: absolute paths were compared as if they were already
  forward-slash file ids.** Every instance was silent — the comparison went false, the code took its
  "not found" branch, and a whole feature vanished with no error. Dead on Windows as a result: all
  evidence collection (so the notebook never filled), `find`'s repo-wide scan pass (so grep-recall
  returned zero coverage, taking `near` relations with it), Rails controller-to-view edges and
  constant autoload, Laravel container edges, Go workspaces, npm/yarn/pnpm workspace discovery, C++
  CMake include roots, and the wired-hook health check in `status` — the one thing that would have
  caught the bug above. Most of it traced to a single line in the directory walker. The
  absolute-path-versus-file-id invariant is now explicit and stamped in one shared funnel, so the
  patch and probe paths cannot drift from the walker. Windows goes from 48 failing tests to 814
  passing, verified end-to-end on a real 9,913-file repo, and a Windows CI lane now runs on every
  change. `status` also prunes records whose repo no longer exists. (#159)
- **`find` and `gs` no longer stall for 12 seconds waiting on a rebuild they cannot outwait.** A
  reader that found the cache behind git HEAD blocked for up to 12s hoping for a re-save, while the
  keeper was starting a full rebuild — measured at 94.8s on 9,913 files. The wait always expired and
  then served the same index the reader already held, and every subsequent call in that window paid
  its own 12s. The wait was longest and most futile exactly when the drift was largest, which is the
  "tool feels slow, so the agent goes back to grep" failure. The keeper now publishes what it is
  doing before it starts, and a reader seeing a rebuild serves what it has immediately. A stamp is
  only believed while the process that wrote it is alive, and no stamp still means keep waiting —
  the common patch case is worth a few seconds. `status` shows in-progress work first, since it
  explains a stale index better than any "last run" timestamp. Indexing, the patch-versus-rebuild
  decision, the cache format and the atomic swap are untouched. (#160)
- **Reading a file through the shell now counts as reading a file.** The nudge that warns about a
  grep spiral treated `cat` as a search and recognised only the editor's own Read tool, so an agent
  working through the shell was told it was spiralling for doing exactly what the nudge asks for.
  Reads via `cat`, `head`, `tail`, `sed -n`, `jq` and inline scripts in any language
  (`node -e`, `python3 -c`, `php -r`, heredocs) are now recognised on both the nudge and the
  notebook-capture side, matched on the file-open call in the script body rather than on the
  interpreter's name. Editing through the shell counts too, so the co-change signal above reaches
  an agent that never touches an edit tool. Both are deliberately conservative: a script whose file
  path is computed rather than written literally claims nothing, because a wrong filename is worse
  than silence. (#161)

## [2.3.0] - 2026-08-23

### Added
- **`gs` now shows "Edited together": the files that keep changing in the same commits as the one
  you asked about, taken from git history.** The import graph answers "what does this file
  reference"; it cannot answer "what do people always edit alongside this file" when nothing
  imports or calls across the pair. A study of ~11k co-edited pairs across four repositories found
  53-71% of co-edited files are unreachable through the graph at any depth: a sibling
  implementation sharing an interface, a test written in a different language from the code it
  covers, a template kept in sync by naming convention, anything wired at runtime. Stacked on the
  1-hop graph `gs` already reports, co-change adds 14 points of recall on django (43.2% to 57.2%)
  and 10.2 points on arches (38.3% to 48.5%). The section is labelled a habit, not a dependency,
  and prints the evidence ("changed together in 14 of this file's 17 commits") so a weak pairing
  reads as weak. Two to three partners, never a list. Derived by the keeper into a `cochange.json`
  sidecar beside the cache, keyed on git HEAD so an uncommitted edit never re-walks history; a
  missing sidecar renders no section rather than an empty one. Rendered in **every** `gs` view,
  including the narrowed ones, and files connected by an import edge are excluded so everything
  shown is a file the graph did not give you. (#156)
- **`coldstart graph`: an interactive map of your codebase, opened in your browser.** Every indexed
  file is one point on a sphere whose latitude is its directory; click any file to explore its
  neighbourhood two levels at a time. Every relation is named rather than drawn as an anonymous
  line: imports, calls (with the symbol names), edited-together from git history, and files sharing
  a notebook note. Output is a single self-contained HTML file with the data baked in. **No
  dependencies, no build step, no network:** it works offline, and nothing about your code leaves
  the machine. Human-only, like `kb view`, and deliberately not an MCP tool. Flags: `--out`,
  `--no-open`, `--json`.
- The same viewer, running on coldstart's own codebase, is now live at
  [coldstartmcp.dev/graph](https://coldstartmcp.dev/graph/).

### Changed
- **`gs`'s `Related` section now renders in every view too, not only `full`.** It lists files that
  share a rare identifier or string token with the one you asked about where no import edge connects
  them (migration to model, config-by-name registration, cross-language pairs). It was full-view
  only, so `--view symbols` on a large file — the call where name-reference neighbours matter most —
  silently dropped them. Its exclusion set now reads the import graph directly for the same reason
  the `Edited together` section does: the heading promises "no import edge", and the imports and
  importers lists cannot back that promise when a narrow view leaves them empty and the full view
  caps them.

### Security
- Opening the generated viewer in a browser no longer routes through `cmd /c start` on Windows.
  `cmd` re-parses its own command line, so a file path containing `&`, `^` or `|` would have been
  interpreted rather than opened; the path derives from the repo location and from `--out`. Both
  `coldstart graph` and `kb view` now use `rundll32.exe url.dll,FileProtocolHandler`, which takes
  the path as one literal argument with no shell in between. Reported by CodeQL on #157.

### Fixed
- **The notebook's own graph in `kb view` was drawing almost nothing.** It rendered only hand-typed
  `[[wikilinks]]`, and agents essentially never write those, so a 108-note notebook showed 9
  connected notes across 8 links. Notes that anchor the same file are now linked as well (capped at
  8 per note, ordered by shared-file count, drawn dashed to keep them distinct from an explicit
  wikilink). The same notebook now shows 76 connected notes across 113 links.

## [2.2.18] - 2026-08-11

### Fixed
- **Windows: every `child_process` spawn was missing `windowsHide`, so the daemon (and any hook
  spawned by Claude Code/Cursor/Codex) flashed a visible console/terminal window constantly.**
  Reported and first patched by [@lnorton89](https://github.com/lnorton89) (7 sites: `keeper.js`
  self-relaunch, `git`/ripgrep probes, the notebook viewer's browser-open call). This release adds
  `windowsHide: true` to 4 more sites in `src/indexer/git.ts` (high-frequency: fires on every
  keeper cache save/reconcile) and ~13 more across `hooks/*.mjs` (the recall/nudge/elicit hooks
  shipped by `coldstart init`), found via an exhaustive audit of every `execFile`/`execFileSync`/
  `spawn` call site. A permanent static test (`tests/windows-hide-coverage.test.ts`) now guards
  against any future call site reintroducing the gap. Verified on a real `windows-latest` CI
  runner (daemon/CLI shape) and on real Windows 11 hardware (hooks shape). (#149, #151)

## [2.2.17] - 2026-08-08

### Changed
- **Marketing site rebuilt on Astro and moved to the custom domain `coldstartmcp.dev`,** off
  `github.io`. `README.md`, `package.json` (`homepage`), and `server.json` (`websiteUrl`, icon,
  docs link) now point at the new domain; GitHub Pages 301-redirects the old URL. (#137)

## [2.2.16] - 2026-08-06

### Fixed
- **Durable capture worklist was keyed by session alone, so a subagent's capture could clobber the
  main agent's checklist.** A subagent shares its parent's session id; `kb write`/capture now key
  the worklist by `<session>-<agent>` instead, with `--agent` (default `main`) added alongside
  `--session`. A session-less `kb write` now touches no worklist rather than guessing "the
  freshest" one and downgrading an unrelated agent's coverage. (#133)
- **Cursor/Codex `/capture-notes` couldn't see their own hosts' automatic capture evidence.**
  Their automatic Stop hooks wrote to host-prefixed tmp markers (`coldstart-cursor-kb-*`,
  `coldstart-codex-kb-*`) while manual capture read the shared `coldstart-kb-*` marker. All three
  hosts now write/read the same marker prefix. Cursor/Codex `/capture-notes` also gained real
  session scoping via a `CAPTURE_SENTINEL` their recall hooks detect and resolve to the invoking
  session, instead of falling back to a refuse-or-guess message. A captured read-only file whose
  worklist artifact went missing is now recovered by manual capture instead of staying lost. (#134)

### Changed
- **Capture payload split into a permanent instructions file + a small per-session worklist.** The
  ~150-line static DECIDE-FIRST/per-note/FLOWS/WRITE instructions, previously duplicated byte-for-
  byte into every session's `.worklist-<sid>-<aid>.md`, now render once into a gitignored
  `.coldstart/notebook/.capture-instructions.md` (version-tagged so a template edit self-heals a
  stale copy). The per-session file shrank from ~10KB to a ~400-byte worklist + pointer; delivered
  content is unchanged. (#135)

## [2.2.15] - 2026-08-03

### Fixed
- **Notebook capture writes could silently under-write notes.** The capture checklist + write
  contract was delivered one-shot, so a long session's compaction could scroll it away before the
  agent got to writing, leaving it to re-derive the note shape from memory. Chained `kb write a &&
  kb write b && ...` calls also weren't atomic despite looking like they should be: one malformed
  spec's non-zero exit silently killed every note queued behind it. And the documented `retract`
  form — `{"op":"retract","id":"<id>","target":{"kind":"note"}}` — always errored, because the
  validator demanded an undocumented `type` (and, for file notes, `path`) that callers didn't have.
  (#127, closes #128)

### Added
- **Batch write** (`src/kb/write-batch.ts`), shared by CLI `kb write <array.json>` and MCP
  `kb_write` `specs`: author every note as one JSON array, written in a single call. Malformed
  notes are now reported together instead of atomically failing the whole chain; a single object
  still works as a batch of one.
- **Durable capture worklist** (`src/kb/durable-worklist.ts` + `hooks/capture-payload.mjs`): the
  whole capture payload is now written to `.coldstart/notebook/.worklist.md` (backed by a
  structured `.worklist.json`), so the agent can re-`Read` it after the one-shot delivery scrolls
  out of context. Replaces the tmpdir "N of M" manifest, which only credited brand-new creates.
- `op:"retract"` now infers `type` from the target note and drops the file-note `path`
  requirement, so the documented retract form actually works.

## [2.2.14] - 2026-08-03

### Fixed
- **The keeper's automatic anchor-symbol backfill wrote to the wrong note, then disabled itself.** A file
  note picks up a secondary anchor for every path it lists in `verified`, but those anchors are
  unfillable by construction: `kb write` overwrites a file record's anchors with a single entry at
  `spec.path` ("the file IS the anchor"). Backfilling one under *its* own path therefore addressed a
  different note entirely — the intended anchor stayed empty, so the pass re-fired on every watcher
  cycle, and after three passes the keeper's streak cap tripped and turned auto-backfill off for the
  rest of its lifetime. Now only the anchor whose path derives the note's id is filled; secondary
  anchors are left alone. Verified against a live keeper: fires once, converges on the next pass, no
  extra note created. (`src/kb/repair.ts`, `src/index-manager.ts`)
- **That machine write also un-reviewed a note's aliases.** It advanced `edits` past
  `aliasesVerifiedAtEdit`, so a note reconciled through `kb repair-aliases` in 2.2.13 resurfaced on the
  next run as though a human judgement had gone stale. The backfill now carries the stamp forward — but
  only when the note was already verified as of its current edit, never asserted fresh.
  (`src/kb/repair.ts`)
- Tripping the keeper's auto-repair streak cap now logs once instead of failing silent. A capped streak
  never runs again (so it can never reset), which is the safe direction, but was previously invisible.
  (`src/index-manager.ts`)
- `scripts/replay-recall-gates.mjs` contained a literal NUL byte used as a composite-key separator, so
  git treated the whole script as binary — no diffs, no blame. Now written as a `\u0000` escape.

## [2.2.13] - 2026-08-02

### Fixed
- **`kb repair-aliases` reappeared with the same notes on every run — it had no way to record "already
  reviewed, still accurate."** Unlike `kb repair`'s mechanical checks, which naturally clear once a note
  is fixed, "these aliases are still true" is a judgment call that left no trace, so a note stayed on the
  worklist forever even after being confirmed correct. Fixed with an explicit `aliasesVerifiedAtEdit`
  stamp, set only when a `kb write` carries `aliasesVerified:true` — never implied by an ordinary edit,
  so an unrelated write can't silently mark aliases as reviewed. A note drops off the worklist once
  nothing has changed since its stamp, and reappears the moment a later write touches its aliases again.
  (`src/kb/fold.ts`, `src/kb/alias-repair.ts`, #123)
- **The naive version of that fix would have broken pagination.** The eligible-notes list shrinks as
  notes get marked reviewed, so continuing to advance `--offset` by the page size — the documented way
  to page through a truncated worklist — would silently skip whatever slid into that position on the next
  call. Fixed by changing the resume contract instead of the slicing: mark a batch verified, then re-run
  with **no offset** — reviewed notes are simply gone from the list, so a fresh call from the top is
  always "what's still outstanding." `offset`/`nextOffset` still work for read-only browsing, just aren't
  the resume mechanism anymore. Regression-tested (15 notes / page size 10: mark page 1 verified, re-call
  at offset 0, confirm the other 5 with no skip or repeat). (#123)

## [2.2.12] - 2026-08-02

### Added
- **`kb repair-aliases`: a separate, paginated worklist for reconciling `identityAliases`.** A
  note's `identityAliases` are meant to stay true forever, but a note rewritten several times can
  carry words that were really symptom vocabulary for an earlier write — a different problem from
  `kb repair`'s `missing-identity-aliases` check, which only catches notes with *no* aliases at
  all. The new command surfaces every active file/flow note's current (capped) aliases alongside
  what's hidden past the render cap, 10 notes at a time, so an agent can retract a stale alias
  without blindly resurfacing an older one the cap was hiding. It changes nothing itself —
  reconciling is always an agent judgment call through the ordinary `kb write` path. Wired as the
  `kb repair-aliases` CLI verb, the `kb_repair_aliases` MCP tool, and `/repair-aliases` on Claude
  Code, Cursor, and Codex, through the same command table `/capture-notes` and `/repair-notes`
  already use. (`src/kb/alias-repair.ts`, #121)
- **Anchor symbols now backfill automatically as notes are written.** Single-purpose file notes
  missing `anchors[].symbols` get them filled in mechanically from the code index, capped at 15 and
  never overriding a symbol an agent already curated. This already ran from `kb repair` and
  `coldstart init`; it's now also fired by the keeper itself after every notebook write, so a fresh
  note gets its symbols within one debounce cycle with no manual repair step. A streak counter caps
  it at 3 consecutive auto-fixing passes as a loop guard. (`src/kb/repair.ts`, `src/index-manager.ts`, #121)

### Changed
- **A note's `aliases` field is now two fields: `identityAliases` and `incidentAliases`.**
  `identityAliases` keep the old union-forever, capped-at-12 behavior — the file/flow's stable
  name and role. `incidentAliases` are new: symptom words tied to *this* write's summary,
  **replaced wholesale** (not unioned) the next time the summary changes, so bug-hunt vocabulary
  from an old, fixed issue doesn't pile up forever. Retracting an alias works the same for either
  field. (`src/kb/fold.ts`, `src/kb/types.ts`, `hooks/note-shape.mjs`, #121)

### Fixed
- **Notes written before the alias split would have silently lost alias search on upgrade.** Older
  `.raw` logs use the flat `aliases` key the fold no longer read once the split landed — a real,
  live-data regression caught before shipping (49 of this repo's own notes used the old shape). A
  backward-compat fold rule now folds a bare `aliases` into `identityAliases`, matching its old
  union-forever behavior, so every existing notebook stays searchable across the upgrade with no
  migration step. (`src/kb/fold.ts`, #121)

## [2.2.8] - 2026-07-25

### Fixed
- **Notebook capture almost never fired on the "descent" signal.** The score that decides when
  to offer a capture was supposed to grow with every turn of engagement, but a prior change made
  discussion/synthesis turns read as *quiet* — which silently deleted the only score-growth term
  a read-and-discuss session has, so capture collapsed onto the commit boundary and `descent`
  fired zero times in practice. The trigger now asks two questions of two separate counters:
  *"has enough happened?"* counts **every** stop, *"has it wound down?"* counts only quiet stops.
  A one-file read-and-discuss session now arms and fires as intended. (`hooks/trigger.mjs`, #96)
- **`coldstart init` exited before the index was built.** `init` spawned the background keeper and
  returned immediately, so the agent's very first `find` hit a cold cache, printed "keeper is still
  building this repo", and fell back to grep — a first impression of coldstart being broken. `init`
  now blocks on the first index with live progress (`keeper is building the index… (Ns)`) and a
  clear terminal line for each outcome (ready / slow repo / spawn failure). (`src/init.ts`, #96)
- **`coldstart --version` and `--help` could hang** waiting on keeper/stdin work that those commands
  never need; they now return immediately. (#96)
- **The notebook worklist could name files from another repository.** `init.cwd` tracks the session
  shell, so a `cd` out of the repo (into a cloned/forked/worktree'd project) let a capture record
  foreign absolute paths — even files that exist in no repo at all — as if they were local. The repo
  root is now frozen once, by walking up to `.coldstart/notebook`, and reused for the rest of the
  session regardless of where the shell wanders. (`hooks/kb-elicit.mjs`, #102)

### Changed
- **Flow notes are easier to create, and the flow decision is always recorded.** The capture
  checklist's flow section previously biased agents toward folding every observation into one
  existing note; it now leads neutrally and states an explicit create-vs-update rule (a *different*
  missing fact is a new flow, even in the same subsystem). A `kb flow-decision` line runs on every
  capture as its own step — even when no note was written — so the flow gate's behavior can be
  measured. This telemetry is **local-only**; nothing leaves your machine. (#100, #102)
- **The MCP server survives directory build-sandbox introspection.** Registries like Glama boot the
  server and probe every capability; the server declared `resources`/`prompts` support but returned
  `-32601 (Method not found)` when asked to list them, aborting the introspection mid-pass so no
  tools were ever recorded. It now advertises empty `resources`/`prompts` lists and defers
  `roots/list` until after the client's `initialized` notification, so a full capability scan
  completes and all tools are inspected. (`src/server/mcp.ts`, #101)

## [2.2.7] - 2026-07-24

### Fixed
- **The notebook view reloaded in a loop.** The keeper regenerates
  `.coldstart/notebook/index.html` on every KB-notes refresh, but the live watcher didn't
  mirror the walker's hidden/excluded-dir rules — so it caught the keeper's *own* regen write
  as "repo changed" → cache save → notes refresh → regen, forever. `src/watcher.ts` now drops
  paths under a hidden/excluded directory via a shared `isUnderExcludedDir`
  (`src/constants.ts`) that `patchIndex` reuses, so the rule can't drift between the two.
  Auto-refresh on *real* note writes is unaffected — those arrive via `.raw/*.jsonl`. (#92)
- **`coldstart stop` is a real command**, and unknown subcommands now error instead of being
  silently matched. (#92)
- **The keeper self-reaps when its binary disappears.** `watchOwnBinary` (`src/daemon-lock.ts`)
  polls the keeper's own entry script every 15s and shuts down after two consecutive misses —
  two, so a transient unlink+rewrite during `npm update` doesn't trigger a spurious exit. (#92)
- **No LICENSE file in the repository.** `package.json`, npm, and the README all declared MIT,
  but the license text was nowhere in the tree — so GitHub's license detection reported `null`
  and every downstream directory that reads it (the MCP registry consumers, Glama) showed the
  package as unlicensed. Added the MIT text at the repo root; npm packs `LICENSE` into the
  tarball regardless of the `files` allowlist.

### Changed
- `server.json` now tracks the release version (it was stranded at 2.2.6 while `package.json`
  moved to 2.2.7). Both `version` and `packages[0].version` must equal the published npm
  version — the registry validates `mcpName` against the *published tarball*, so a mismatch
  here fails at publish time, not at validation time.
- `package.json` gained an `author` field (previously unset, so npm rendered it blank) and its
  `repository.url` now uses the canonical `git+https://...git` form.

## [2.2.6] - 2026-07-23

### Fixed
- **MCP registry publish returned 403 on a namespace-casing mismatch.** The registry grants
  `io.github.<GitHubUsername>/*` using the account's **exact** casing, and 2.2.4/2.2.5 shipped
  the username lowercased — so `mcp-publisher publish` failed with *"You do not have permission
  to publish this server. You have permission to publish: io.github.AkashGoenka/*"*. Corrected
  in both `server.json` (`name`) and `package.json` (`mcpName`); the two must stay identical,
  and the registry checks `mcpName` against the *published npm tarball*, which is why the fix
  needs its own release.

## [2.2.5] - 2026-07-23

### Added
- **The MCP server now tells the agent that `coldstart init` exists.** A user who installs
  coldstart from the MCP registry gets the six tools but never runs `init`, so no hooks are
  wired — no automatic capture, no recall — and nothing told them. The server now sets the
  protocol's `instructions` field, which clients send to the model **once at the initialize
  handshake** rather than on every tool call, so setup guidance no longer has to ride on the
  tool descriptions (which load into context every session). Says what the two layers are and
  that `init` wires the hooks.

- **Richer registry listing.** `server.json` now carries an `icons` entry (the site logo) and
  a publisher-provided `_meta` block spelling out the `npm i -g` → `coldstart init` setup and
  why it matters. `_meta` is documented as metadata "for downstream registries" (Glama,
  mcp.so and friends) — a survey of 100 published entries found *no* server using it and
  nothing known to render it, so treat it as opportunistic rather than a delivery channel.

### Fixed
- **`server.json` would have been rejected by the MCP registry.** The registry schema caps
  `description` at **100 characters**; 2.2.4 shipped 215, so `mcp-publisher publish` would
  have failed validation. Trimmed to 85 and added the optional `title` field. `server.json`
  is now validated against the published `2025-12-11` schema with a real JSON-Schema
  validator rather than by eye.
- **npm truncated the package description mid-word.** npm cuts display at ~250 characters
  and the 2.2.4 description was 289, so it rendered ending in `…no-shell MCP server f`.
  Trimmed to 213.

## [2.2.4] - 2026-07-23

### Changed
- **Package metadata now says "memory."** The npm `description` and `keywords` still
  carried the pre-2.0 "fast static navigation" framing and contained no *memory* token
  at all, so npm search — and the aggregators that crawl those fields — had nothing to
  match "codebase memory" or "agent memory" against. Both now lead with the notebook and
  name the supported clients. No behaviour change.

### Added
- **`server.json` — listing in the official MCP registry.** `registry.modelcontextprotocol.io`
  is the canonical index MCP-aware clients enumerate. Publishing there requires an
  `mcpName` in `package.json` that the registry validates against the *published npm
  tarball*, so the entry can only reference a version that already exists on npm — which
  is why this ships as its own release.

## [2.2.3] - 2026-07-22

### Added
- **`/capture-notes` — capture notes on demand.** Capture is trigger-timed, but you
  sometimes know a moment is worth recording before the score crosses the threshold —
  a hard-won debugging insight, a confirmed absence, a decision that didn't touch many
  files. `/capture-notes` fires the *same* capture flow immediately: same worklist, same
  checklist, only the trigger threshold is skipped. It never forces a write — the agent
  still decides what (if anything) is worth a note. Wired by `coldstart init` for all
  three clients: a `/capture-notes` slash command for **Claude Code** and **Cursor**, and
  a repo-scoped `capture-notes` **skill** for **Codex** (invoke with `$capture-notes`) —
  Codex's custom prompts are global and deprecated, so a skill is the supported surface
  there. `coldstart unwire` removes all of them. Runs by hand too:
  `node <install>/hooks/kb-elicit.mjs --manual`.

  Implemented as a `--manual` branch on the existing capture hook rather than a second
  capture path: with no hook stdin it self-discovers the session (the freshest marker
  whose recorded files resolve under the root, which also prevents picking up another
  repo's session) and is **read-only on that marker**, so an on-demand capture can never
  perturb automatic firing.

## [2.2.2] - 2026-07-22

### Fixed
- **Notebook capture fires reliably again.** The Stop-hook trigger had over-tightened:
  descent required *two* consecutive quiet stops and a prose-heavy "synthesis" turn
  counted as *active*, so on real sessions capture never descended and collapsed onto
  the git-HEAD-drift path alone. Descent now needs a single quiet stop
  (`DESCENT_QUIET = 1`), synthesis turns count as quiet, and the redundant surge path
  was removed. (#83)
- **Subagent capture no longer silently skips workflow-nested transcripts.** Claude
  Code writes parallel/batched subagent transcripts under
  `subagents/workflows/wf_*/agent-<id>.jsonl`; the resolver only looked at the flat
  `subagents/agent-<id>.jsonl` path and logged `subagent-transcript-missing`. It now
  resolves both layouts recursively and skips compaction (`acompact*`) agents. (#83)
- **Resume no longer dumps a diluted capture blob.** When the OS cleared the tmp
  session marker (e.g. a session resumed days later) and the transcript was already
  large, the hook reprocessed the entire history as this-turn work and cap-fired an
  over-broad worklist. A fresh marker meeting a >400-line transcript now baselines the
  offset instead. Also fixes an off-by-one where a trailing empty split element
  inflated the stored line count and dropped the first line of the next slice. (#83)

### Added
- **`coldstart status` reports install health.** It prints the installed version and
  warns when a keeper is running an older version than the installed binary
  (remedy: `coldstart restart`) or when a repo's wired hook paths no longer exist
  because a node/nvm or npm-prefix change moved the global install
  (remedy: `coldstart init`). Turns "the update didn't take" into a one-command
  diagnosis.
- **The notebook `kb view` stays live.** Once `index.html` has been generated, the
  background keeper re-renders it whenever notes change, so a plain browser reload
  shows the latest — no need to re-run the command. The file is never created
  automatically; that stays the explicit `kb view`.

## [2.2.1] - 2026-07-18

### Fixed
- **Notebook capture now survives Claude Code `/compact`.** The Stop-hook capture
  pipeline slices the session transcript by a stored line offset. `/compact`
  rewrites the transcript to a far shorter compacted version, so the stored offset
  pointed *past* the new end — `slice()` returned empty and every subsequent turn's
  evidence was silently dropped (files stayed `captured`, the trigger never
  re-armed) for the rest of the session. A shrink guard now resets the offset when
  the transcript is shorter than expected, reprocessing the compacted transcript
  from its start. (#81)
- **`init` no longer skips Claude wiring when `CLAUDE.md` only *mentions*
  `@coldstart.md` in prose.** The `wireClaudeImport` idempotency check matched the
  import substring anywhere in the file, so a prose reference counted as "already
  wired" and the real import was never added. The check is now per line. (#80)

## [2.2.0] - 2026-07-18

### Changed
- **Trigger-timed notebook capture (v5).** The always-fire Stop gate is gone. Every
  Stop updates per-file evidence records (edit/read/gs tiers; mentions and
  `.coldstartignore`'d files never count) and advances a trigger state machine
  (score = uncaptured reads + 2×settled edits + active stops; arm at 10, fire on
  descent / surge / cap). Most stops exit silently. Descent and surge fire
  **non-blocking** — the capture payload is delivered with the user's next prompt
  via the recall hook, so the stop itself is never interrupted; only a git-HEAD
  drift (a manual commit boundary) blocks. `.coldstartignore` moved under
  `.coldstart/`. Cursor, Codex, and the MCP `kb_write` surface were brought to v5
  parity. (#77, #79)

## [2.1.1] - 2026-07-13

### Fixed
- **Recall now surfaces a note when the prompt names its file path.** The recall
  hook (`kb search --hook`, the `UserPromptSubmit` injector) previously stayed
  silent when a user asked about a file directly — e.g. *"what does
  `arches/urls.py` do"* — even when a fresh, on-point note existed. Two causes:
  `parseTerms` splits on `.` and whitespace but **not `/`**, so a `/`-glued path
  fails its alnum token filter and is discarded (and a sub-3-char extension like
  `py` is dropped) — a bare path yields zero terms; and even space-separated, a
  path's words are common in a themed notebook and fail the hook-mode rarity gate.
  A **path-name override** now admits any note whose anchor path appears in the
  (squash-normalized) prompt as a strong, discriminating hit that bypasses the
  rarity and suppression gates and leads its freshness tier. Scoped to recall
  only — `find` and tool-mode `kb search` are unchanged. A minimum path length
  keeps trivially short paths from grazing arbitrary prose. (#75)

## [2.1.0] - 2026-07-12

### Changed
- **WASM-only parse engine — `node-tree-sitter` dropped entirely.** Every grammar
  now parses on **web-tree-sitter (WASM)**; the native `tree-sitter` core and all
  14 native grammar packages are removed from `package.json`. `.wasm` grammars are
  inert data — no node-gyp, no install scripts, no per-grammar peer-dep — so the
  whole native-build problem class is retired at once: the peer-dependency install
  hang, npm 12's install-script/node-gyp block, and the kotlin prebuild gap. All 15
  grammars are vendored in `vendor/wasm/` (12 copied from the grammar packages' own
  shipped wasm; c#/kotlin/xml built from source). Behaviour is byte-identical to the
  native engine (proven on ~12 repos with the natives pruned from `node_modules` —
  edge counts match exactly) and 1.3–3.6× faster through the walk-heavy parse+extract
  phase. **This makes coldstart a plain `npm i` package — the `--legacy-peer-deps`
  flag is no longer needed once this ships to npm.** (#68, supersedes the opt-in
  `COLDSTART_WASM=1` prototype in the closed #67.)

### Added
- **`coldstart unwire` — the reverse of `init`.** `npm uninstall` can't clean the
  per-repo artifacts `init` writes (npm fires no reliable pre/postuninstall, and a
  global uninstall has no registry of inited repos), so — like husky — coldstart
  ships an explicit reverse command. It strips only coldstart-owned markers from the
  files `init` touched (reusing `init`'s own idempotency detectors, so removal is
  symmetric with how it writes), never clobbering user content in shared files:
  hook entries, the `@coldstart.md` import, the `AGENTS.md` block, the
  `[mcp_servers.coldstart]` table, and fully-owned files (`coldstart.md`,
  `.cursor/rules/coldstart.mdc`). All four clients are swept unconditionally. The
  **notebook is kept by default** (committed/shared user data); `--purge` also
  deletes `.coldstart/notebook/` and its git plumbing. Idempotent — a second run
  reports all-absent and exits 0. (#69)

### Changed
- **Tighter notebook capture prompt (flow notes + partial-read guard).** A 22-flow
  audit on a real human-use notebook found ~32% of flow notes were feature
  inventories, single-file mechanisms, or bare call-chains, and ~3% of file notes
  overclaimed from partial reads. The elicit prompt now fires a **flow** note on what
  the repo *is* (the relationship between files is itself the knowledge), not what the
  session did — gated on naming the one fact a reader of all the file notes would still
  miss, and leading the flow's summary with it — with an explicit never-a-flow list
  (feature parts-list, one-file mechanism, gotcha-free chain). New rules forbid
  asserting a method/branch/config key not verified this session or describing a file
  not actually read. All clients inherit via the shared detector core. (#70)
- **Long-session capture no longer drops notes; search checkpoint gated on writes.**
  The capture hook's once-per-session marker became a per-file session delta, so a long
  chat that reads many files still elicits a note at the end; the search-quality nudge
  now fires only when a git-fingerprint write actually happened. (#64)

### Internal
- Grammars are loaded via **static imports** so a bundler (bun) can embed them,
  ahead of the WASM cutover. (#65)
- Added a Google Analytics (GA4) tag to the marketing site's home and docs pages. (#66)

## [2.0.3] - 2026-07-10

### Changed
- **Unified install + setup docs; inline guidance for Cursor & Codex.** `init` now
  embeds the full coldstart guidance **inline** in the client's own rules file for
  Cursor (`.cursor/rules/coldstart.mdc`) and Codex (`AGENTS.md`) — neither resolves
  `@file` references — instead of a separate `coldstart.md` they'd never read. Claude
  Code and Other still get `coldstart.md` + an `@coldstart.md` import. Install and
  setup instructions unified across README, site, and the generated guidance. (#63)

## [2.0.2] - 2026-07-10

### Added
- **Branch-reactive notebook notes.** Notes now react to the checked-out branch:
  anchors absent on this branch are demoted (the note isn't served as truth for code
  that isn't here), and byte-exact file renames are followed so a moved anchor keeps
  its freshness instead of going stale. (#58)

### Changed
- **Capture gated on task durability across all host hooks.** A note is elicited only
  after a session did real, durable work — not on trivial or aborted turns — uniformly
  across the Claude/Codex/Cursor capture hooks. (#59)
- **Site redesign** — dark, terminal-native home page, new snowflake logo, docs reskin,
  and SEO metadata. (#60)
- **README leads with self-maintaining knowledge** — the pitch opens on the notebook
  (durable, agent-written, freshness-checked) rather than navigation alone. (#62)

### Fixed
- **Subagent capture restates its deliverable last.** On `SubagentStop`, the capture
  hook's block-decision message was becoming the subagent's last message — so a finder
  subagent returned "no note" instead of its findings and the parent re-asked. The hook
  now restates the deliverable last on `SubagentStop` only. (#61)

## [2.0.1] - 2026-07-09

### Changed
- Moved the **Install** section to the top of the README (right after the intro),
  ahead of the conceptual sections.
- Added a `homepage` field pointing to the docs site
  (https://akashgoenka.github.io/coldstart/) and a `bugs` issues link, so the npm
  package page links to the site instead of falling back to the repo.

### Fixed
- Bumped the transitive `fast-uri` dependency `3.1.2 → 3.1.3` (CVE-2026-13676).
  Not exploitable here — `ajv` uses it only for JSON-Schema `uri`-format validation,
  not host-based security decisions — but this clears the Snyk alert.

## [2.0.0] - 2026-07-08

Major release. The package is renamed, the CLI is now the primary surface, and the
process model is rebuilt around a single background keeper with stateless readers.

### Changed (BREAKING)
- **Package renamed `coldstart-mcp` → `@cstart/coldstart`.** The CLI is the primary
  surface now; MCP is the no-shell fallback. `coldstart-mcp` on npm is deprecated and
  points here. The `coldstart` and `coldstart-mcp` binary names are both retained, so
  the CLI command is still `coldstart` and existing MCP configs keep working. Migrate with
  `npm uninstall -g coldstart-mcp && npm install -g @cstart/coldstart --legacy-peer-deps && coldstart init`.
- **Tools/commands renamed to `find` + `gs`** (matching the CLI verbs):
  `get-overview` → `find`, `get-structure` → `gs`. Exposed identically as CLI
  commands (`coldstart find` / `coldstart gs`, the primary path) and as MCP tools
  (`find` / `gs`, for no-shell clients) with byte-identical output.
- **Tool surface reduced from 4 to 2.** `trace-deps` and `trace-impact` are gone;
  their jobs (file-level import graph, symbol-level callers/implementors/extenders)
  fold into `gs`. A single file-scoped `gs` call returns symbols (with per-symbol
  cross-file callers), 1-hop outbound imports, and reverse importers. `view` takes
  `full` (default) / `symbols` / `imports` / `importers` / `callers`.
- **One keeper, thin readers — the HTTP-serving daemon is removed.** The background
  process (`coldstart --daemon`) now *only* keeps the on-disk cache fresh
  (watch → patch/rebuild → save); it serves nothing. `find`/`gs` and the stdio MCP
  server are stateless readers over that cache, lazy-spawning the keeper. No more
  bridge, HTTP server, or port. The lockfile drops `port`; `status` is HTTP-free
  (lockfile PID + cache `meta.json` mtime); the `doctor` command is removed (its
  "is my index fresh?" job is covered by `status`).
- **`init` rewritten around a single `coldstart.md`, multi-client.** `coldstart init`
  asks two things — experience (`cli`/`mcp`) and client (`claude`/`cursor`/`codex`/
  `other`, never auto-detected) — and writes one `coldstart.md` at the repo root
  carrying all agent guidance. **Claude Code, Codex, and Cursor are all first-class**
  — each gets platform-specific find/gs navigation hooks plus notebook recall/capture
  hooks: Claude via `.claude/settings.json`, Codex via `.codex/hooks.json` (with an
  `AGENTS.md` section), Cursor via `.cursor/hooks.json` (with a `.cursor/rules/coldstart.mdc`
  rule). Other clients get `coldstart.md` + printed directions. All writers merge
  idempotently. `init` also warms the index in the background so the first lookup is instant.
- **Cache format v18 — consumer-scoped, gzipped, generational.** The single giant
  JSON blob is replaced by gzipped segments split by consumer (find / gs / keeper)
  over an interned file table, written in atomic **generations** (`meta.json` names
  the current one and is written last; the previous generation is kept). Readers
  load a **profile** — `find` loads a fraction of what the keeper needs — and can
  never persist a partial index or read a mixed-generation cache. Old caches
  auto-invalidate on first run. Measured on a 16k-file repo: disk 132 → 8.9 MB,
  load 885 → ~350 ms.
- **The cache TTL is removed.** Time never invalidates a correct index. Validity is
  now format version + git HEAD + startup reconcile + the live watcher (see Added).

### Added
- **Startup reconcile — the index is always fresh, without a TTL.** When the keeper
  starts, it stat-checks every indexed file against a `[mtime, size]` fingerprint
  stamped at parse time (~100–200 ms for 16k files) and diffs git against the
  indexed HEAD (untracked via porcelain; non-git repos fall back to a walk), then
  **patches** exactly what changed while nothing was watching. A branch switch that
  used to force a 96 s rebuild on a 16k-file repo is now a ~3 s patch.
- **Readers never build.** `find`/`gs`/MCP wait for the keeper's cache on a miss
  (progress to stderr) and for its reconcile re-save on git-HEAD drift, instead of
  silently running a full build inline — possibly several concurrently. In-process
  build survives only as the no-keeper fallback and `coldstart index`.
- **Ripgrep recall engine.** `find`'s repo-wide reference scan resolves a real
  ripgrep — `COLDSTART_RG` → PATH → bundled `@vscode/ripgrep` → editor-app copies —
  verifies it, and persists the winner in `~/.coldstart/searcher.json` (stat-revalidated,
  auto-re-resolved on failure). Fallbacks: `git grep` → `grep` → pure-Node scan.
  Warm `find` on a 16k-file repo: ~3.8 s → ~2 s, parity with a raw `rg` sweep.
- **Self-checking index.** After every incremental patch the index is linted against
  structural invariants (edge endpoints exist, adjacency mirrors edges, …); a
  violation triggers an automatic rebuild. After every save a rotating 50-file
  fingerprint audit catches watcher-missed events and re-patches the drift.
- **Keeper observability.** `keeper-state.json` (last reconcile/patch/rebuild/save)
  and `repair.jsonl` (append-only failure log, 256 KB cap, survives restarts) are
  written beside the cache; `coldstart status` renders both. `coldstart restart`
  gains `--root <dir>`. The patch threshold now scales with repo size
  (max(30, 20% of indexed files)).
- **Notebook (experimental): `coldstart kb`.** A repo-local, agent-written knowledge
  base under `.coldstart/notebook/` — append-only `.raw` log as source of truth,
  derived Markdown notes, anchor-freshness stamps from the index (a keeper-derived
  `kb-notes.json` sidecar; `kb search` never loads the code index), two-phase
  `kb write` (candidates → `--into <id>` or `--new`), plus capture/recall hooks
  wired by `init` for Claude Code, Codex, and Cursor. The read/write surface is also
  exposed as MCP tools (`kb_search` / `kb_lookup` / `kb_write` / `kb_status`) for
  no-shell clients; `kb commit` stays CLI/human-only. Verbs: `search` / `lookup` /
  `write` / `commit` / `status` / `lint` / `render` / `view` / `init` / `migrate`
  (`kb view` opens a single-file HTML browser of the notebook).
- **`gs` returns the enclosing method body on a `--match`/`--symbol` miss** instead
  of an empty result.
- **Navigation + notebook hooks wired by `init` (Claude Code, Codex, Cursor).**
  A PostToolUse/`postToolUse` nudge that flags search behaviour going wrong, a
  PreToolUse/`preToolUse` guard that denies an exact `find` re-run, plus notebook
  capture (session/subagent end) and recall (prompt time). Merged idempotently —
  every other setting and any foreign hooks are preserved; a malformed config is
  left untouched. The handlers are surface-agnostic: a shared `normalizeColdstartCall`
  rewrites an MCP `find`/`gs` call into the equivalent CLI command string, so the
  detectors run unchanged whether the agent reached coldstart via the CLI or the MCP
  tools. Claude/Codex/Cursor share one protocol-neutral detector core, differing only
  in input adaptation, transcript walk, and output envelope. Hooks point at the running
  install (`installRoot()`) — no version-pinned copy — so `npm update` is picked up
  automatically and `npm uninstall` disables them. The hooks ship in the package (`hooks/`).

### Fixed
- **Keeper could outlive a deleted/taken-over lockfile.** `fs.watch` can miss the
  lockfile delete event, leaving an orphan keeper co-writing the cache with its
  replacement. The keeper now also polls its lockfile (30 s) and exits when the file
  is gone or names a foreign PID.
- **Hidden/excluded dirs leaked into the index via patch.** The watcher and
  reconcile's porcelain pass could feed `patchIndex` paths the walker would never
  visit (`.claude/settings.json`, `.coldstart/` notebook writes, `node_modules/`).
  The patch now mirrors the walker's directory rules. Regression test:
  `tests/patch-hidden-dirs.test.ts`.
- **Stale-HEAD reader stalls.** Two paths could save a cache whose recorded git HEAD
  predated a checkout (reconcile-clean-with-drift, and the live-watcher path), making
  every subsequent reader wait out the full drift window. HEAD is now refreshed at
  save time.
- **Keeper log was always empty** — the daemon inherited `--quiet` from its spawner;
  it now ignores it (the log is its only observability channel).
- **`find` untracked-file coverage + single-threaded scans.** The grep pass now also
  searches untracked files and runs single-threaded per term — measured faster and
  it stops stealing cores from the agent.
- **Convention-edge freshness on incremental patch.** Editing a single Rails/Django/
  Laravel/C# convention file used to drop that file's synthetic convention edges
  (and reference fields) until the next full rebuild, because the incremental patch
  stripped them and never rebuilt them. `patchIndex` now re-runs the idempotent
  synthetic-edge passes, and a shared `baseIndexedFile()` keeps the buildIndex /
  runProbe / patch construction sites from drifting. Regression test:
  `tests/patch-synthetic-freshness.test.ts`.

### Internal
- Dedup pass: shared tree-sitter node helpers (`extractors/node-helpers.ts`), a
  shared parser factory (`extractors/parser-factory.ts`), and a `MAX_DIR_WALK_DEPTH`
  constant replace ~20 copied helpers, 13 hand-rolled parser singletons, and a magic
  number. Dead code removed (`bridge`, `http-daemon`, `doctor`, `scoring`, `glob`,
  the skill, plus several unused helpers).

## [1.5.0] - 2026-05-22

Resolver-focused release: coldstart reconstructs more of the import/reference graph across more languages, so `get-overview`, `trace-deps`, and `trace-impact` surface relationships that convention-over-configuration frameworks previously hid. All changes are backward-compatible — no config or API changes; reindex happens automatically on startup.

### Added
- **Broader convention-aware resolution.** Frameworks wire much of their coupling by convention (name→file rules resolved at runtime), leaving no import text to follow. This release teaches coldstart those conventions so the edges show up in the graph:
  - **Rails** — synthetic edges for `has_many` / `belongs_to` / `has_one` / `has_and_belongs_to_many` associations (gated to `app/models/`), `config/routes.rb` resource/route → controller edges, and bidirectional controller↔view folder pairing.
  - **Ruby constant autoload** — nesting-aware constant resolution following Ruby's lexical `Module.nesting` lookup. A bare `Invite` inside `module Members` now resolves to `Members::Invite` (e.g. `app/models/members/invite.rb`) instead of missing it or binding to a top-level `Invite` homonym. Same technique as Packwerk's `ConstantResolver` and Shopify's Rubydex.
  - **C# / PHP / Python** — additional convention edges (DI/container resolution, framework reference patterns) and a Python WSGI/ASGI bucket split.
- **JVM same-package short-name qualification (Java + Kotlin).** Bare type references to classes in the same package are now qualified to their fully-qualified name and resolved, recovering intra-package edges that short-name references previously dropped.
- **`trace-impact` call-site line numbers.** `trace-impact` now reports the exact line of each caller/implementor/extender, so you can jump straight to the reference rather than re-scanning the file.

### Changed
- **Resolver hygiene** — consistent Rails fileId conventions and the Python WSGI/ASGI bucket split, plus per-specifier synthetic-edge counts surfaced in `--probe` output for easier auditing.

### Scope & non-goals
- Resolution stays deliberately lightweight: constant/type references only — no method-dispatch tracing, `constantize`/reflection, or polymorphic resolution (the runtime-dynamic tail that's genuinely unrecoverable statically). coldstart is an evidence ranker for navigation, not a replacement for a language server.

## [1.4.4] - 2026-05-13

### Changed
- **Install instructions switched from `npx` to global install.** The recommended setup is now `npm install -g coldstart-mcp --legacy-peer-deps` followed by `coldstart-mcp init`. The previous `npx -y coldstart-mcp@latest init` could hang indefinitely on fresh machines: tree-sitter grammar packages declare conflicting `peerDependencies` ranges (`^0.21.x` vs `^0.22.x`), and npm's strict resolver enters a long retry loop when there's no lockfile to anchor resolution — exactly the condition `npx` creates. We can't set `--legacy-peer-deps` from inside the package (npm reads install config only from the user's environment), so the flag must come from the install command. README + TROUBLESHOOTING updated. No code changes.

## [1.4.3] - 2026-05-12

### Fixed
- **Version-mismatch restart (#1):** Daemon now writes its package version to the lockfile. Bridge compares versions before attaching; on mismatch, old daemon is SIGTERM'd (5s grace, then SIGKILL fallback) and a new daemon spawns. Fixes silent stale-code execution after package upgrades.
- **Cache dir self-heal (#2):** Daemon watches `~/.coldstart/indexes/<x>/` parent and triggers a full rebuild if `meta.json` is deleted (e.g., user runs `rm -rf ~/.coldstart/indexes/<x>/`). Existence-check prevents loop (daemon's own writes don't trigger rebuild).
- **Daemon lockfile auto-cleanup (#6):** Daemon watches `~/.coldstart/daemon/` and exits cleanly if its own lockfile is deleted (e.g., user runs `rm ~/.coldstart/daemon/foo.json`). Prevents zombie daemons consuming ~100MB when lockfile is manually cleaned.
- **Bridge tails daemon log to stderr (#4):** Bridge now watches the daemon's logfile and streams new lines to `process.stderr` in real-time. Daemon startup output (walking, parsing, resolving) is now visible in the IDE's Output panel instead of disappearing to `~/.coldstart/daemon/<x>.log`. The bridge poll-waits up to 5 s for the log file to appear (it's created async by the spawned daemon) and uses positional `readSync` from a tracked offset, so the tailer is event-driven (zero CPU at idle) and never re-reads bytes already streamed. Log rotation is detected via size-shrink and offset resets to 0.

### Added
- **`coldstart-mcp doctor` subcommand (#3):** Health check for the daemon running on cwd. Hits `/status`, reports PASS (exit 0) or FAIL (exit 1) with brief diagnostics (no daemon, stale PID, unreachable HTTP, index build failure).
- **`coldstart-mcp restart [--all]` subcommand (#5):** Kill daemons and clean lockfiles. Without `--all`, restarts the daemon for cwd; with `--all`, restarts all daemons the user has running.

## [1.4.2] - 2026-05-12

### Fixed
- `init` no longer runs a second `npm install --prefix ~/.coldstart/versions/<v>/`. That install hung indefinitely on npm's dep resolver oscillating between `tree-sitter ^0.21` (needed by `@tree-sitter-grammars/tree-sitter-xml` and `tree-sitter-c-sharp`) and `tree-sitter ^0.22` (our direct dep). With no lockfile in an empty `--prefix`, npm's idealTree algorithm cycles 89,000+ `placeDep ROOT` lines without converging.
- `init` now copies the already-resolved `node_modules` from the running install (npx cache, global, or local devDep) into `~/.coldstart/versions/<version>/` via `fs.cpSync`. First-run cost drops from "indefinite hang" to 2–5 s. No network, no compile, no npm involvement.

## [1.4.1] - 2026-05-12

### Fixed
- `npx coldstart-mcp@latest init` crashed with `ReferenceError: __filename is not defined`. The package ships as ESM (`"type": "module"`), where `__filename`/`__dirname` are CommonJS-only. `src/init.ts` and `src/migrate.ts` now derive `__filename` from `import.meta.url` via `fileURLToPath`.

## [1.4.0] - 2026-05-12

### Changed
- `coldstart-mcp init` now writes `.mcp.json` entries using direct `node` invocation against a stable install at `~/.coldstart/versions/<version>/`. Previously used `npx -y coldstart-mcp` which caused MCP startup timeouts on machines where `npm exec`'s integrity-check tax exceeded the 30 s MCP timeout.
- Server auto-migrates legacy `.mcp.json` entries on startup. If your config has `"command": "npx"`, it gets rewritten on first launch (with backup). Opt out via `COLDSTART_NO_AUTO_MIGRATE=1`.

### Why
- Fixes "MCP connection timed out after 30000ms" reported by users on common configurations.
- See `NPX_COLD_START_2026-05-11.md` for the diagnosis.
