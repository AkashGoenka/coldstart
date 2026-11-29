/**
 * coldstart init — wire coldstart into a project.
 *
 * Model: a single `coldstart.md` lives at the repo root and carries ALL the
 * agent-facing guidance. Clients pull it in by reference, so future wording
 * changes touch only coldstart.md, never the client's own rules file.
 *
 * init asks two things (or takes `--experience` / `--client` flags):
 *   1. EXPERIENCE — how the agent invokes coldstart:
 *        - `cli` (recommended) → runs `coldstart find` / `coldstart gs` (shell).
 *        - `mcp`               → calls the `find` / `gs` MCP tools (no shell).
 *      This selects the coldstart.md flavor and the hook matcher surface.
 *   2. CLIENT — which tool to wire (never auto-detected; the user always picks):
 *        - Claude Code → CLAUDE.md imports `@coldstart.md`; find/gs hooks in
 *          `.claude/settings.json`. (MCP experience also writes `.mcp.json`.)
 *        - Cursor      → `.cursor/rules/coldstart.mdc` carries the FULL guidance
 *          inline (Cursor doesn't resolve `@file` refs in rules), rewritten every
 *          init; Cursor-specific navigation + notebook hooks in
 *          `.cursor/hooks.json`. (MCP) also writes `.cursor/mcp.json`.
 *        - Codex       → AGENTS.md carries the full guidance inline in a marked
 *          block (Codex has no `@file` include); Codex-specific
 *          navigation + notebook hooks in `.codex/hooks.json`. (MCP) writes
 *          `[mcp_servers.coldstart]` into `.codex/config.toml`.
 *        - Other       → write coldstart.md only; print wiring directions.
 *
 * Claude, Codex, and Cursor receive separate hook entrypoints. They share the
 * protocol-neutral detector core; only input adaptation, the transcript walk,
 * and the output envelope differ per host (Cursor capture parses its own JSONL).
 */

import { SURFACE_FILE } from '../hooks/surface.mjs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { ensureKeeper, waitForKeeperCache } from './keeper.js';
import { initSkeleton, logMetric } from './kb/store.js';
import { CAPTURE_SENTINEL } from '../hooks/capture-sentinel.mjs';
import { disabledFlagPath, enabledFlagPath } from '../hooks/embed-recipe.mjs';
import { embedderDisabled, embedderOff, notifyEmbedder, request as embedRequest } from '../hooks/embed-client.mjs';
import { getCacheDir } from './cache/disk-cache.js';

const __filename = fileURLToPath(import.meta.url);

const DIVIDER = '─'.repeat(60);
export const IMPORT_LINE = '@coldstart.md';

function out(msg: string): void {
  process.stderr.write(msg + '\n');
}

// ---------------------------------------------------------------------------
// coldstart.md content — two checked-in flavors under templates/, one written
// per experience. Editing docs = editing plain markdown (templates/coldstart.
// {cli,mcp}.md), not escaped TS template strings. templates/ ships in the npm
// package (package.json "files") beside dist/, so it resolves from the running
// install. Trade-off: the ~shared prose lives in both files — keep them in sync
// when you edit shared guidance (only the find/gs phrasing + notebook commands
// genuinely differ between flavors).
// ---------------------------------------------------------------------------

/** Absolute path to a flavored coldstart.md template. templates/ sits beside
 *  dist/ in both the checkout and the published package (dist/init.js → ..). */
function coldstartMdTemplatePath(mode: 'cli' | 'mcp'): string {
  return path.resolve(path.dirname(path.dirname(__filename)), 'templates', `coldstart.${mode}.md`);
}

/** The coldstart.md body for a flavor, read from its checked-in template. */
export function coldstartMd(mode: 'cli' | 'mcp'): string {
  return fs.readFileSync(coldstartMdTemplatePath(mode), 'utf8');
}

// ---------------------------------------------------------------------------
// Stable install resolution + MCP entry (printed for no-shell / other clients)
// ---------------------------------------------------------------------------

/**
 * Package root of the running coldstart install — the dir holding `dist/`,
 * `hooks/`, `templates/`, and `package.json`. Derived from THIS module's own
 * location, so it resolves identically whether we run compiled (`dist/init.js`)
 * or from source (`src/init.ts`); no HOME lookup, no copy.
 *
 * We point hooks and MCP config straight at this live install. `npx` is no
 * longer a supported flow (install is `npm i -g @cstart/coldstart` then `coldstart
 * init`), so the running path is always stable — which makes the old
 * version-pinned copy into `~/.coldstart/versions/<v>/` pure liability:
 *   - `npm update -g @cstart/coldstart` is now picked up automatically (no stale snapshot).
 *   - `npm uninstall -g @cstart/coldstart` makes the wired hooks no-op (their
 *     `node <install>/hooks/…` path is gone, so they fail open) — but it does NOT
 *     remove the per-repo entries/files init wrote. `coldstart unwire` (see
 *     unwire.ts) is the explicit reverse that strips those; run it before uninstall.
 */
function installRoot(): string {
  const root = path.dirname(path.dirname(__filename)); // <install>/dist/init.js → <install>
  if (!fs.existsSync(path.join(root, 'hooks'))) {
    throw new Error(`coldstart install at ${root} is missing hooks/ — reinstall coldstart`);
  }
  return root;
}

function mcpServerEntry(cwd: string): { command: string; args: string[] } {
  const entryPath = path.join(installRoot(), 'dist', 'index.js');
  return { command: 'node', args: [entryPath, '--root', cwd] };
}

/**
 * Absolute path to the shipped hooks dir (sibling of `dist/`) in the running
 * install. The path written into settings.json / hooks.json points at the live
 * install, so uninstalling coldstart disables the hooks (see installRoot).
 */
function resolveHooksDir(): string {
  return path.join(installRoot(), 'hooks');
}

/**
 * `node "<abs path>"` — the command string every host config and slash-command
 * body is built from.
 *
 * **The quotes are load-bearing.** A hook `command` is a shell string, and the
 * hosts hand it to a POSIX shell even on Windows (Claude Code runs hooks
 * through Git Bash), which strips every backslash in an unquoted Windows path:
 *
 *   node C:\Users\me\...\hooks\find-nudge.mjs   →   node C:Usersme...find-nudge.mjs
 *
 * node then resolves that drive-relative remainder against the cwd, so EVERY
 * fire dies with `Cannot find module`. Hooks fail open by design, so nothing
 * ever surfaces it — the whole nudge/preguard/recall/capture layer is silently
 * dead on Windows (5,555 fires / 0 successes over two weeks in the report that
 * prompted this fix). Double quotes survive both `sh` and `cmd.exe`, and they
 * also cover install paths containing spaces (`C:\Program Files\...`) on every
 * platform.
 *
 * The idempotency detectors (`isColdstartHookEntry` and friends) match on the
 * script FILENAME, not the whole string, so quoted and legacy-unquoted entries
 * are both recognised: a re-run of `init` upgrades an existing broken entry in
 * place, and `unwire` still strips it.
 */
function nodeCommand(scriptPath: string): string {
  return `node "${scriptPath}"`;
}

// ---------------------------------------------------------------------------
// Notebook (kb) setup — skeleton, git wiring, and the Claude recall/capture
// hooks. Shared by `coldstart init` (always) and the `coldstart kb init` alias.
// ---------------------------------------------------------------------------

// The notebook recall (UserPromptSubmit) + capture (Stop/SubagentStop) hook
// entry files, in the shipped hooks/ dir. Distinct from the find/gs hooks, so
// they merge into settings.json independently.
const KB_HOOK_RECALL = 'kb-recall.mjs';
const KB_HOOK_ELICIT = 'kb-elicit.mjs';
// The compaction hook (all three hosts): clears the session's recall-dedup
// state so notes shown before a compact become re-injectable.
const KB_HOOK_COMPACT = 'recall-compact.mjs';

/** True if a hook-array entry is one of OUR kb hooks (by filename) — so re-init
 *  strips + refreshes instead of duplicating. */
export function isKbHookEntry(entry: unknown): boolean {
  const hooks = (entry as { hooks?: unknown })?.hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((h) => {
    const cmd = (h as { command?: unknown })?.command;
    return typeof cmd === 'string' && (cmd.includes(KB_HOOK_RECALL) || cmd.includes(KB_HOOK_ELICIT) || cmd.includes(KB_HOOK_COMPACT));
  });
}

/**
 * Merge the notebook recall/capture hooks into `.claude/settings.json`.
 * Idempotent (strips prior kb entries, re-adds), preserves the find/gs hooks
 * and any foreign entries, fail-safe on invalid JSON. Points at the same
 * version-pinned stable hooks dir the find/gs hooks use (survives npm update).
 */
export function wireClaudeKbHooks(cwd: string): 'created' | 'updated' | { error: string } {
  let hooksDir: string;
  try {
    hooksDir = resolveHooksDir();
  } catch (e) {
    return { error: `could not resolve a stable install path (${e})` };
  }
  const dir = path.join(cwd, '.claude');
  const filePath = path.join(dir, 'settings.json');

  let settings: Record<string, unknown> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') settings = parsed as Record<string, unknown>;
    } catch {
      return { error: `${filePath} is not valid JSON — left untouched; wire the kb hooks manually` };
    }
  }
  const hooksCfg = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, unknown>;
  const stripOurs = (arr: unknown): unknown[] => (Array.isArray(arr) ? arr : []).filter((e) => !isKbHookEntry(e));
  const entry = (file: string): unknown => ({ hooks: [{ type: 'command', command: nodeCommand(path.join(hooksDir, file)) }] });
  hooksCfg.UserPromptSubmit = [...stripOurs(hooksCfg.UserPromptSubmit), entry(KB_HOOK_RECALL)];
  hooksCfg.Stop = [...stripOurs(hooksCfg.Stop), entry(KB_HOOK_ELICIT)];
  hooksCfg.SubagentStop = [...stripOurs(hooksCfg.SubagentStop), entry(KB_HOOK_ELICIT)];
  hooksCfg.PreCompact = [...stripOurs(hooksCfg.PreCompact), entry(KB_HOOK_COMPACT)];
  settings.hooks = hooksCfg;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(settings, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

/** Is any `.raw` note file already git-tracked? If so the repo is (or was)
 *  sharing its notebook — adding an ignore line would create a confusing
 *  tracked-but-ignored divergence, so we leave it shared. */
function notebookRawTracked(cwd: string): boolean {
  try {
    const listed = execFileSync('git', ['ls-files', '.coldstart/notebook/.raw'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    return listed.trim().length > 0;
  } catch {
    return false; // not a git repo, or git unavailable — treat as untracked
  }
}

const NOTEBOOK_IGNORE_LINE = '.coldstart/';
const hasNotebookIgnore = (text: string): boolean =>
  text.split('\n').some((l) => { const t = l.trim(); return t === '.coldstart/' || t === '.coldstart'; });

/** Privacy default: add `.coldstart/` to the repo's root .gitignore so the
 *  notebook stays local. Skipped when `.raw` is already tracked (don't flip an
 *  existing shared repo). */
function addNotebookGitignore(cwd: string): 'added' | 'present' | 'kept-shared' {
  if (notebookRawTracked(cwd)) return 'kept-shared';
  const giPath = path.join(cwd, '.gitignore');
  let gi = '';
  try { gi = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : ''; } catch { /* create below */ }
  if (hasNotebookIgnore(gi)) return 'present';
  fs.appendFileSync(giPath, (gi && !gi.endsWith('\n') ? '\n' : '') + NOTEBOOK_IGNORE_LINE + '\n');
  return 'added';
}

/** Opt-in to share: drop the `.coldstart/` ignore line if we (or the user) added
 *  it, so `.raw` becomes committable. The inner notebook .gitignore still keeps
 *  notes/ + .metrics/ out. */
function removeNotebookGitignore(cwd: string): 'removed' | 'absent' {
  const giPath = path.join(cwd, '.gitignore');
  if (!fs.existsSync(giPath)) return 'absent';
  const lines = fs.readFileSync(giPath, 'utf8').split('\n');
  const kept = lines.filter((l) => { const t = l.trim(); return t !== '.coldstart/' && t !== '.coldstart'; });
  if (kept.length === lines.length) return 'absent';
  fs.writeFileSync(giPath, kept.join('\n'));
  return 'removed';
}

/** merge=union on the append-only .raw logs — concurrent appends conflict at
 *  EOF under naive merge; union keeps both sides and the ts-sorted fold makes
 *  interleave order irrelevant. */
function ensureGitattributes(cwd: string): void {
  const gaPath = path.join(cwd, '.gitattributes');
  const line = '.coldstart/notebook/.raw/*.jsonl merge=union';
  let ga = '';
  try { ga = fs.existsSync(gaPath) ? fs.readFileSync(gaPath, 'utf8') : ''; } catch { /* create below */ }
  if (ga.includes(line)) return;
  try {
    fs.appendFileSync(gaPath, (ga && !ga.endsWith('\n') ? '\n' : '') + line + '\n');
  } catch (e) {
    out(`  (could not write .gitattributes: ${e instanceof Error ? e.message : e})`);
  }
}

/**
 * Notebook file setup — client-agnostic. Creates the skeleton, sets the
 * merge=union attribute, and applies the storage choice: private by default
 * (gitignore `.coldstart/`), or committable when `commit` is set. Does NOT wire
 * hooks — those are Claude-specific (see wireClaudeKbHooks).
 */
// Scaffolded once by init when absent — the discoverable face of the ignore
// layer. The DEFAULTS live in hooks/ignore.mjs (single source of truth); this
// file only ADDS or negates. User edits are never touched again. Lives in
// .coldstart/ and is PERSONAL: a sibling .coldstart/.gitignore keeps it out of
// git even when the notebook itself is shared (defaults ship in code, so every
// collaborator has the same baseline without the file).
const COLDSTARTIGNORE_TEMPLATE = `# .coldstartignore — files the notebook never writes notes for (gitignore syntax).
# Personal file (gitignored): the built-in defaults apply for everyone; lines
# here ADD to them on this machine only. Defaults already cover: *.json,
# lockfiles, dist/ build/ coverage/, *.min.*, *.map, *.snap, .env*,
# images/fonts/binaries. Re-include a default with "!".
# Examples:
#   *.generated.ts
#   docs/
#   !tsconfig.json
`;

const IGNOREFILE_GI_LINE = '.coldstartignore';

export function ensureColdstartignore(cwd: string): 'created' | 'kept' {
  const dir = path.join(cwd, '.coldstart');
  fs.mkdirSync(dir, { recursive: true });
  // Keep the ignore file itself out of git (shared-notebook repos commit
  // .coldstart/ contents; this file stays per-developer).
  const gi = path.join(dir, '.gitignore');
  let giText = '';
  try { giText = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : ''; } catch { /* create below */ }
  if (!giText.split('\n').some((l) => l.trim() === IGNOREFILE_GI_LINE)) {
    fs.appendFileSync(gi, (giText && !giText.endsWith('\n') ? '\n' : '') + IGNOREFILE_GI_LINE + '\n');
  }
  const p = path.join(dir, '.coldstartignore');
  if (fs.existsSync(p)) return 'kept';
  fs.writeFileSync(p, COLDSTARTIGNORE_TEMPLATE);
  return 'created';
}

export function setupNotebook(cwd: string, commit: boolean): void {
  initSkeleton(cwd);
  ensureGitattributes(cwd);
  if (ensureColdstartignore(cwd) === 'created') {
    out('  .coldstart/.coldstartignore — created (personal; files the notebook skips; gitignore syntax, defaults built in)');
  }
  if (commit) {
    const r = removeNotebookGitignore(cwd);
    out(`  notebook      — shared: .raw + okf.yaml committable, publish with \`coldstart kb commit\`${r === 'removed' ? ' (removed prior ignore rule)' : ''}`);
  } else {
    const r = addNotebookGitignore(cwd);
    const note =
      r === 'kept-shared' ? 'left shared (.raw already git-tracked)'
      : r === 'added' ? 'private: .coldstart/ gitignored (share later with `coldstart init --commit-notebook`)'
      : 'private: .coldstart/ already gitignored';
    out(`  notebook      — ${note}`);
  }
  logMetric(cwd, 'capture', { event: 'init' });
}

// ---------------------------------------------------------------------------
// Writers
// ---------------------------------------------------------------------------

export function writeColdstartMd(cwd: string, mode: 'cli' | 'mcp'): 'created' | 'updated' {
  const filePath = path.join(cwd, 'coldstart.md');
  const existed = fs.existsSync(filePath);
  fs.writeFileSync(filePath, coldstartMd(mode));
  return existed ? 'updated' : 'created';
}

/** Ensure CLAUDE.md exists and imports coldstart.md via `@coldstart.md`. */
export function wireClaudeImport(cwd: string): 'created' | 'added' | 'present' {
  const filePath = path.join(cwd, 'CLAUDE.md');
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# Project guidance\n\n${IMPORT_LINE}\n`);
    return 'created';
  }
  const existing = fs.readFileSync(filePath, 'utf8');
  // LINE check, not substring: a CLAUDE.md can mention `@coldstart.md` in
  // backticked prose (this repo's own does), and Claude Code does not resolve
  // imports inside code spans — only a standalone line wires the guidance.
  // Symmetric with unwire's line-based strip.
  if (existing.split('\n').some((l) => l.trim() === IMPORT_LINE)) return 'present';
  const sep = existing.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(filePath, `${sep}\n${IMPORT_LINE}\n`);
  return 'added';
}

// Hook entry files (in the shipped hooks/ dir). The PostToolUse nudge fires
// search-behaviour advice; the PreToolUse guard denies an exact find re-run.
const HOOK_PRE = 'find-preguard.mjs';
const HOOK_POST = 'find-nudge.mjs';
const CODEX_HOOK_PRE = 'codex-find-preguard.mjs';
const CODEX_HOOK_POST = 'codex-find-nudge.mjs';
const CODEX_KB_HOOK_RECALL = 'codex-kb-recall.mjs';
const CODEX_KB_HOOK_ELICIT = 'codex-kb-elicit.mjs';

const CURSOR_HOOK_PRE = 'cursor-find-preguard.mjs';
const CURSOR_HOOK_POST = 'cursor-find-nudge.mjs';
const CURSOR_KB_HOOK_RECALL = 'cursor-kb-recall.mjs';
const CURSOR_KB_HOOK_ELICIT = 'cursor-kb-elicit.mjs';

// PreToolUse matcher — surface-agnostic: fires for the CLI `coldstart find`
// (Bash) AND the `mcp__coldstart__find` tool. A plain regex alternation, so it
// works in both Claude's and Codex's matcher engine unchanged.
const PRE_MATCHER = 'Bash|mcp__coldstart__find';

interface HookCommand {
  type: 'command';
  command: string;
}
interface HookMatcher {
  matcher: string;
  hooks: HookCommand[];
}
interface HookSet {
  PreToolUse: HookMatcher[];
  PostToolUse: HookMatcher[];
}

/** True if a hook-array entry is one WE wrote (by entry filename), so re-running
 *  init can strip + refresh it instead of duplicating it. */
export function isColdstartHookEntry(entry: unknown): boolean {
  const hooks = (entry as { hooks?: unknown })?.hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((h) => {
    const cmd = (h as { command?: unknown })?.command;
    return typeof cmd === 'string' && (cmd.includes(HOOK_PRE) || cmd.includes(HOOK_POST));
  });
}

export function isCodexHookEntry(entry: unknown): boolean {
  const hooks = (entry as { hooks?: unknown })?.hooks;
  if (!Array.isArray(hooks)) return false;
  const owned = [HOOK_PRE, HOOK_POST, KB_HOOK_RECALL, KB_HOOK_ELICIT, KB_HOOK_COMPACT,
    CODEX_HOOK_PRE, CODEX_HOOK_POST, CODEX_KB_HOOK_RECALL, CODEX_KB_HOOK_ELICIT];
  return hooks.some((h) => {
    const cmd = (h as { command?: unknown })?.command;
    return typeof cmd === 'string' && owned.some((file) => cmd.includes(file));
  });
}

/**
 * Build the coldstart hook entries (find-dedup guard + behavioral nudge).
 * `postMatcher` differs by engine: Claude uses `*` for match-all, Codex uses the
 * regex `.*`. Everything else is identical — the shipped handlers are the same.
 */
function coldstartHooks(hooksDir: string, postMatcher: string): HookSet {
  const preCmd = nodeCommand(path.join(hooksDir, HOOK_PRE));
  const postCmd = nodeCommand(path.join(hooksDir, HOOK_POST));
  return {
    PreToolUse: [{ matcher: PRE_MATCHER, hooks: [{ type: 'command', command: preCmd }] }],
    PostToolUse: [{ matcher: postMatcher, hooks: [{ type: 'command', command: postCmd }] }],
  };
}

/** Merge our hook entries into an existing `hooks` config object, stripping any
 *  prior coldstart entries first (idempotent re-run) and preserving foreign ones. */
function mergeHooks(hooksCfg: Record<string, unknown>, entries: HookSet): void {
  const stripOurs = (arr: unknown): unknown[] =>
    (Array.isArray(arr) ? arr : []).filter((e) => !isColdstartHookEntry(e));
  hooksCfg.PreToolUse = [...stripOurs(hooksCfg.PreToolUse), ...entries.PreToolUse];
  hooksCfg.PostToolUse = [...stripOurs(hooksCfg.PostToolUse), ...entries.PostToolUse];
}

/**
 * Register the find/gs search hooks in the project's `.claude/settings.json`.
 *
 * Merges (never clobbers): preserves every other setting and any non-coldstart
 * hooks. Idempotent — strips our prior entries (matched by entry filename) and
 * re-adds them, so a re-run refreshes a stale hook path without duplicating.
 * Fail-safe — if settings.json exists but is not valid JSON, we leave it alone
 * and report, rather than overwrite a file the user owns.
 */
export function wireClaudeHooks(cwd: string): 'created' | 'updated' | { error: string } {
  let hooksDir: string;
  try {
    hooksDir = resolveHooksDir();
  } catch (e) {
    return { error: `could not resolve a stable install path (${e})` };
  }

  const dir = path.join(cwd, '.claude');
  const filePath = path.join(dir, 'settings.json');

  let settings: Record<string, unknown> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') settings = parsed as Record<string, unknown>;
    } catch {
      return { error: `${filePath} is not valid JSON — left untouched; wire hooks manually` };
    }
  }

  const hooksCfg =
    settings.hooks && typeof settings.hooks === 'object'
      ? (settings.hooks as Record<string, unknown>)
      : {};
  mergeHooks(hooksCfg, coldstartHooks(hooksDir, '*'));
  settings.hooks = hooksCfg;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(settings, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

/**
 * Register Codex-specific navigation and notebook hooks. Event envelopes are
 * intentionally handled by separate files so Codex rollout/subagent behavior
 * can evolve without risking the Claude integration.
 */
export function wireCodexHooks(cwd: string): 'created' | 'updated' | { error: string } {
  let hooksDir: string;
  try {
    hooksDir = resolveHooksDir();
  } catch (e) {
    return { error: `could not resolve a stable install path (${e})` };
  }

  const dir = path.join(cwd, '.codex');
  const filePath = path.join(dir, 'hooks.json');

  let config: Record<string, unknown> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') config = parsed as Record<string, unknown>;
    } catch {
      return { error: `${filePath} is not valid JSON — left untouched; wire hooks manually` };
    }
  }

  const hooksCfg =
    config.hooks && typeof config.hooks === 'object'
      ? (config.hooks as Record<string, unknown>)
      : {};
  const stripOurs = (arr: unknown): unknown[] =>
    (Array.isArray(arr) ? arr : []).filter((entry) => !isCodexHookEntry(entry));
  const command = (file: string): HookCommand => ({ type: 'command', command: nodeCommand(path.join(hooksDir, file)) });
  hooksCfg.PreToolUse = [
    ...stripOurs(hooksCfg.PreToolUse),
    { matcher: PRE_MATCHER, hooks: [command(CODEX_HOOK_PRE)] },
  ];
  hooksCfg.PostToolUse = [
    ...stripOurs(hooksCfg.PostToolUse),
    { matcher: '.*', hooks: [command(CODEX_HOOK_POST)] },
  ];
  hooksCfg.UserPromptSubmit = [
    ...stripOurs(hooksCfg.UserPromptSubmit),
    { hooks: [command(CODEX_KB_HOOK_RECALL)] },
  ];
  hooksCfg.Stop = [
    ...stripOurs(hooksCfg.Stop),
    { hooks: [command(CODEX_KB_HOOK_ELICIT)] },
  ];
  hooksCfg.SubagentStop = [
    ...stripOurs(hooksCfg.SubagentStop),
    { matcher: '.*', hooks: [command(CODEX_KB_HOOK_ELICIT)] },
  ];
  // PostCompact, not PreCompact: Codex's PreCompact defers compaction on a
  // non-zero exit, and this hook must never be able to block one.
  hooksCfg.PostCompact = [
    ...stripOurs(hooksCfg.PostCompact),
    { hooks: [command(KB_HOOK_COMPACT)] },
  ];
  config.hooks = hooksCfg;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

/** True if a `.cursor/hooks.json` entry (`{command}`) is one WE wrote. Cursor's
 *  entry shape is flatter than Codex's ({command} vs {matcher,hooks:[…]}), so it
 *  gets its own detector. */
export function isCursorHookEntry(entry: unknown): boolean {
  const cmd = (entry as { command?: unknown })?.command;
  const owned = [CURSOR_HOOK_PRE, CURSOR_HOOK_POST, CURSOR_KB_HOOK_RECALL, CURSOR_KB_HOOK_ELICIT, KB_HOOK_COMPACT];
  return typeof cmd === 'string' && owned.some((file) => cmd.includes(file));
}

/**
 * Register Cursor navigation + notebook hooks in `.cursor/hooks.json`.
 *
 * Cursor's config differs from Codex/Claude: a top-level `version` + a `hooks`
 * map whose events hold FLAT `{command}` entries (no matcher / no nested hooks).
 * `preToolUse`/`postToolUse` are generic (fire for Shell + Read + MCP), so no
 * matcher is needed — the handler filters. The SAME hooks serve both experiences;
 * the handlers normalize a Shell `coldstart find` (cli) and an MCP find (mcp) to
 * one shape, mirroring Codex. Recall rides `beforeSubmitPrompt` (Cursor honors
 * its `additional_context` despite the docs); capture rides `stop`+`subagentStop`.
 *
 * Merges idempotently (strips our prior entries by filename, preserves foreign
 * ones) and is fail-safe on invalid JSON.
 */
export function wireCursorHooks(cwd: string): 'created' | 'updated' | { error: string } {
  let hooksDir: string;
  try {
    hooksDir = resolveHooksDir();
  } catch (e) {
    return { error: `could not resolve a stable install path (${e})` };
  }

  const dir = path.join(cwd, '.cursor');
  const filePath = path.join(dir, 'hooks.json');

  let config: Record<string, unknown> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') config = parsed as Record<string, unknown>;
    } catch {
      return { error: `${filePath} is not valid JSON — left untouched; wire hooks manually` };
    }
  }

  const hooksCfg =
    config.hooks && typeof config.hooks === 'object'
      ? (config.hooks as Record<string, unknown>)
      : {};
  const stripOurs = (arr: unknown): unknown[] =>
    (Array.isArray(arr) ? arr : []).filter((entry) => !isCursorHookEntry(entry));
  const command = (file: string): { command: string } => ({ command: nodeCommand(path.join(hooksDir, file)) });

  hooksCfg.preToolUse = [...stripOurs(hooksCfg.preToolUse), command(CURSOR_HOOK_PRE)];
  hooksCfg.postToolUse = [...stripOurs(hooksCfg.postToolUse), command(CURSOR_HOOK_POST)];
  hooksCfg.beforeSubmitPrompt = [...stripOurs(hooksCfg.beforeSubmitPrompt), command(CURSOR_KB_HOOK_RECALL)];
  hooksCfg.stop = [...stripOurs(hooksCfg.stop), command(CURSOR_KB_HOOK_ELICIT)];
  hooksCfg.subagentStop = [...stripOurs(hooksCfg.subagentStop), command(CURSOR_KB_HOOK_ELICIT)];
  // Cursor has no post-compaction hook; preCompact is observational and the
  // next prompt always lands after the compaction, so clearing early is safe.
  hooksCfg.preCompact = [...stripOurs(hooksCfg.preCompact), command(KB_HOOK_COMPACT)];
  config.hooks = hooksCfg;
  if (config.version === undefined) config.version = 1;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

// ---------------------------------------------------------------------------
// Rules-file writers — each references coldstart.md, never duplicates it
// ---------------------------------------------------------------------------

/** Write `.cursor/rules/coldstart.mdc` — an always-applied rule that carries the
 *  FULL coldstart guidance inline. Cursor does NOT reliably resolve `@file`
 *  references inside a rule body (the old `@coldstart.md` line was silently
 *  ignored, so the CLI workflow never reached the agent), so we embed the whole
 *  coldstart.md body here. Overwritten on every re-run (it owns this file), so
 *  guidance edits flow through on the next `coldstart init`. */
export function wireCursorRule(cwd: string, mode: 'cli' | 'mcp'): 'created' | 'updated' {
  const dir = path.join(cwd, '.cursor', 'rules');
  const filePath = path.join(dir, 'coldstart.mdc');
  const existed = fs.existsSync(filePath);
  const body = `---
description: coldstart — fast codebase navigation (find/gs) before grep/read
alwaysApply: true
---

${coldstartMd(mode)}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, body);
  return existed ? 'updated' : 'created';
}

// ---------------------------------------------------------------------------
// The user-invoked capture command (`/capture-notes`, issue #84)
// ---------------------------------------------------------------------------

/** Capture is trigger-timed, but the user sometimes KNOWS a moment is worth
 *  recording before the score crosses the threshold. This command fires the
 *  EXISTING capture flow on demand: it runs the Stop hook in `--manual` mode,
 *  which rebuilds the same worklist + checklist an automatic fire produces from
 *  the session's accumulated evidence, bypassing only the trigger gate. It never
 *  forces a write — the agent still decides what (if anything) is worth noting.
 *
 *  Nothing repo-specific is baked in (the hook defaults its root to the cwd), so
 *  the invocation is identical across hosts; only each host's wrapper differs.
 *  The install path is absolute and tracks npm updates (see installRoot). */
export const CAPTURE_COMMAND = 'capture-notes';

/** The user-invoked repair command (`/repair-notes`).
 *
 *  Notes written before the required-field shape was frozen are missing fields
 *  their writer was never asked for — correct, but unreachable. `kb repair`
 *  finds them and prints a worklist; the agent does the fixing, because every
 *  gap needs a judgement about the code. Detection runs inside the command, so
 *  a clean notebook produces one line and no work. */
export const REPAIR_COMMAND = 'repair-notes';

/** RETIRED: `/repair-aliases` reconciled search aliases, which notes no longer
 *  carry. No longer wired; kept so `init` and `unwire` delete the files an
 *  older version wrote into a repo. */
export const REPAIR_ALIASES_COMMAND = 'repair-aliases';

/** Every user-invoked command is the same three files with different text.
 *  Keeping them in one table is what stops a host from quietly having only some
 *  of them — `unwire` sweeps the same list. */
export interface UserCommand {
  name: string;
  /** The shell command each host's wrapper runs. `sessionExpr`, when the host
   *  can supply the invoking session id (Claude's `${CLAUDE_SESSION_ID}`), is
   *  passed to `/capture-notes` so it targets THAT session's worklist instead of
   *  guessing the freshest marker. Commands that take no session ignore it. */
  invocation: (sessionExpr?: string) => string;
  /** One line for the Claude front-matter and the init output. */
  description: string;
  /** Codex skills need a longer, trigger-oriented description. */
  skillDescription: string;
  /** What the agent should do with the output. */
  instructions: string;
  /** Cursor/Codex only: this command's own pre-prompt recall hook recognizes
   *  CAPTURE_SENTINEL in the submitted prompt and runs the invocation itself
   *  with the real session id (which the command body has no way to pass in) —
   *  see cursor-kb-recall.mjs / codex-kb-recall.mjs. Commands that need no
   *  session (repair) leave this unset. */
  hookInjected?: boolean;
}

export const USER_COMMANDS: Record<'capture' | 'repair', UserCommand> = {
  capture: {
    name: CAPTURE_COMMAND,
    // `--session` points capture at the invoking session's worklist. It is
    // REQUIRED — without it the hook refuses rather than guess a session
    // (kb-elicit.mjs --manual); Claude supplies it via ${CLAUDE_SESSION_ID}.
    invocation: (sessionExpr) =>
      `${nodeCommand(path.join(resolveHooksDir(), 'kb-elicit.mjs'))} --manual`
      + (sessionExpr ? ` --session "${sessionExpr}"` : ''),
    description: 'Capture notebook notes for the work done so far',
    skillDescription:
      'Capture coldstart notebook notes for the work done so far in this session. Use when the '
      + 'user asks to capture notes, save what was learned, or write up findings before moving on.',
    instructions:
      'Follow the notebook-capture checklist it prints, exactly as you would for an automatic '
      + 'capture: decide what (if anything) is worth writing, and never write a note for a file '
      + 'that is not on the worklist. If nothing about the present code is worth recording, write '
      + 'nothing and say so.',
    hookInjected: true,
  },
  repair: {
    name: REPAIR_COMMAND,
    // The CLI, not a hook: repair reads the notebook and nothing else, so it
    // needs no session and no index. `--root .` keeps it repo-agnostic.
    invocation: () => `${nodeCommand(path.join(installRoot(), 'dist', 'index.js'))} kb repair --root .`,
    description: 'Repair notebook notes that are written but unfindable',
    skillDescription:
      'Repair coldstart notebook notes that are missing the fields which make them findable '
      + '(anchor symbols, a flow\'s verified paths). Use when the user asks to repair, '
      + 'fix, or clean up the notebook, or when notes are not turning up in search.',
    // Deliberately thin: the worklist carries its own instructions, so that the
    // CLI, the MCP tool and all three hosts say the same thing. Repeating them
    // here is how they drift.
    instructions:
      'It prints a worklist and changes nothing. Follow the instructions it prints, and work '
      + 'through every note it lists. If it prints "Nothing to repair here.", stop — there is '
      + 'no work.',
  },
};

/** Delete a command file a retired USER_COMMANDS row once wrote, and its skill
 *  dir when that leaves it empty. Re-running init is how an upgraded repo sheds
 *  it; `unwire` removes the same paths. */
export function removeRetiredCommand(file: string): void {
  if (!fs.existsSync(file)) return;
  fs.unlinkSync(file);
  if (path.basename(file) === 'SKILL.md') {
    const dir = path.dirname(file);
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
}

/** Claude Code: `.claude/commands/<name>.md` → `/<name>`.
 *  Claude expands a leading `!` at submit time, so the output is injected
 *  straight into the prompt and the agent acts on it in the same turn. */
export function wireClaudeCommand(cwd: string, cmd: UserCommand): 'created' | 'updated' {
  // Claude substitutes ${CLAUDE_SESSION_ID} in the command markdown before the
  // leading `!` runs the bash, so capture targets the session the user typed
  // /capture-notes in. Other commands ignore the arg.
  // disable-model-invocation: these are user-typed only (the hooks drive
  // capture/repair on their own), so keep them out of the agent's skill
  // listing entirely instead of spending context on every turn.
  return writeOwnedFile(path.join(cwd, '.claude', 'commands', `${cmd.name}.md`), `---
description: ${cmd.description}
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

!\`${cmd.invocation('${CLAUDE_SESSION_ID}')}\`

${cmd.instructions}
`);
}

/** Cursor: `.cursor/commands/<name>.md` → `/<name>`.
 *  Cursor commands are plain prompt templates with no `!` expansion, so the
 *  body asks the agent to run the command itself — except `hookInjected`
 *  commands, where cursor-kb-recall.mjs recognizes CAPTURE_SENTINEL in this
 *  same submitted prompt and already ran the invocation with the real session
 *  id by the time the agent sees it; the terminal instruction is the fallback
 *  for when that hook is disabled or fails. */
export function wireCursorCommand(cwd: string, cmd: UserCommand): 'created' | 'updated' {
  const body = cmd.hookInjected
    ? `${CAPTURE_SENTINEL}
If a block starting "**Notebook capture point.**" was just injected above into this prompt, that \
IS this command — follow it now, do not also run the terminal command below.

Otherwise (the capture hook is disabled or didn't fire this time), run this in the terminal:

\`${cmd.invocation()}\`

${cmd.instructions}
`
    : `Run this in the terminal:

\`${cmd.invocation()}\`

${cmd.instructions}
`;
  return writeOwnedFile(path.join(cwd, '.cursor', 'commands', `${cmd.name}.md`), body);
}

/** Codex: `.agents/skills/<name>/SKILL.md` → `$<name>`.
 *  Codex custom prompts are global (`~/.codex/prompts`) AND deprecated, so they
 *  can't carry a repo-scoped command. Skills are the supported path and ARE
 *  repo-scoped — Codex walks `.agents/skills` from the cwd up to the repo root. */
export function wireCodexSkill(cwd: string, cmd: UserCommand): 'created' | 'updated' {
  const body = cmd.hookInjected
    ? `---
name: ${cmd.name}
description: ${cmd.skillDescription}
---

${CAPTURE_SENTINEL}
If a block starting "**Notebook capture point.**" was just injected above into this prompt, that \
IS this command — follow it now, do not also run the terminal command below.

Otherwise (the capture hook is disabled or didn't fire this time), run this in the terminal:

\`${cmd.invocation()}\`

${cmd.instructions}
`
    : `---
name: ${cmd.name}
description: ${cmd.skillDescription}
---

Run this in the terminal:

\`${cmd.invocation()}\`

${cmd.instructions}
`;
  return writeOwnedFile(path.join(cwd, '.agents', 'skills', cmd.name, 'SKILL.md'), body);
}

/** These files are coldstart-owned end to end, so a re-run overwrites rather
 *  than merges — that is how guidance edits reach an already-inited repo. */
function writeOwnedFile(filePath: string, body: string): 'created' | 'updated' {
  const existed = fs.existsSync(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body);
  return existed ? 'updated' : 'created';
}

// ---------------------------------------------------------------------------
// The seed-notes skill (prompt-only, no CLI invocation)
// ---------------------------------------------------------------------------

/** `seed-notes`: the multi-agent orchestrator that seeds a fresh notebook
 *  (tested 2026-11-22). Unlike USER_COMMANDS it runs no shell command — the
 *  body IS the prompt — so it lives outside that table. The body is
 *  templates/seed-notes.md (single source; docs/seed-prompt.md points at it).
 *
 *  Wired for all three hosts. Unlike capture/repair it stays MODEL-invocable
 *  on Claude and Codex (USER choice 2026-11-29): only name + description sit
 *  in context; the ~2.5k token body loads on invoke. Because a run costs
 *  many tokens on large codebases, the description and the body's first paragraph both tell the agent
 *  to confirm first. Cursor gets a command (user-typed only). */
export const SEED_COMMAND = 'seed-notes';
const SEED_DESCRIPTION =
  'Seed this repo\'s empty or young coldstart notebook with a one-time multi-agent run '
  + '(can cost quite a lot of tokens on large codebases). Use only when the user explicitly asks to seed, bootstrap or map '
  + 'the notebook; never start it on your own.';

export function seedNotesBody(): string {
  return fs.readFileSync(
    path.resolve(path.dirname(path.dirname(__filename)), 'templates', 'seed-notes.md'), 'utf8');
}

/** Claude Code: a SKILL (not a command) so the agent can invoke it too. */
export function wireClaudeSeedSkill(cwd: string): 'created' | 'updated' {
  return writeOwnedFile(path.join(cwd, '.claude', 'skills', SEED_COMMAND, 'SKILL.md'), `---
name: ${SEED_COMMAND}
description: ${SEED_DESCRIPTION}
---

${seedNotesBody()}`);
}

export function wireCodexSeedSkill(cwd: string): 'created' | 'updated' {
  return writeOwnedFile(path.join(cwd, '.agents', 'skills', SEED_COMMAND, 'SKILL.md'), `---
name: ${SEED_COMMAND}
description: ${SEED_DESCRIPTION}
---

${seedNotesBody()}`);
}

/** Cursor: a plain command (user-typed). */
export function wireCursorSeedCommand(cwd: string): 'created' | 'updated' {
  return writeOwnedFile(path.join(cwd, '.cursor', 'commands', `${SEED_COMMAND}.md`), seedNotesBody());
}

// Back-compat wrappers — the capture command predates the table above.
export const wireClaudeCaptureCommand = (cwd: string) => wireClaudeCommand(cwd, USER_COMMANDS.capture);
export const wireCursorCaptureCommand = (cwd: string) => wireCursorCommand(cwd, USER_COMMANDS.capture);
export const wireCodexCaptureSkill = (cwd: string) => wireCodexSkill(cwd, USER_COMMANDS.capture);

export const AGENTS_START = '<!-- coldstart:start -->';
export const AGENTS_END = '<!-- coldstart:end -->';

/** Ensure AGENTS.md carries the FULL coldstart guidance inline.
 *  Codex and the AGENTS.md standard support NO file-inclusion directive (no
 *  `@file`), and hierarchical discovery only pulls in *nested* AGENTS.md files —
 *  never an arbitrary sibling like coldstart.md. Pointing at coldstart.md would
 *  rely on the agent voluntarily opening a second file, so we embed the whole
 *  body in a marked block, refreshed in place on re-run (idempotent) so the rest
 *  of the user's AGENTS.md is preserved. */
export function wireCodexAgents(cwd: string, mode: 'cli' | 'mcp'): 'created' | 'updated' {
  const filePath = path.join(cwd, 'AGENTS.md');
  const block = `${AGENTS_START}
## Codebase navigation (coldstart)

${coldstartMd(mode)}
${AGENTS_END}`;

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# AGENTS.md\n\n${block}\n`);
    return 'created';
  }
  const existing = fs.readFileSync(filePath, 'utf8');
  const start = existing.indexOf(AGENTS_START);
  if (start !== -1) {
    const end = existing.indexOf(AGENTS_END, start);
    if (end !== -1) {
      const next = existing.slice(0, start) + block + existing.slice(end + AGENTS_END.length);
      fs.writeFileSync(filePath, next);
      return 'updated';
    }
  }
  const sep = existing.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(filePath, `${sep}\n${block}\n`);
  return 'updated';
}

// ---------------------------------------------------------------------------
// MCP config writers (only used for the `mcp` experience)
// ---------------------------------------------------------------------------

/** Merge `{ mcpServers: { coldstart: entry } }` into a JSON MCP config (used for
 *  Claude's `.mcp.json` and Cursor's `.cursor/mcp.json` — identical shape).
 *  Fail-safe on invalid JSON; preserves other servers and keys. */
export function wireJsonMcp(
  cwd: string,
  relFile: string,
  entry: { command: string; args: string[] },
): 'created' | 'updated' | { error: string } {
  const filePath = path.join(cwd, relFile);
  let config: Record<string, unknown> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') config = parsed as Record<string, unknown>;
    } catch {
      return { error: `${filePath} is not valid JSON — left untouched; add the MCP server manually` };
    }
  }
  const servers =
    config.mcpServers && typeof config.mcpServers === 'object'
      ? (config.mcpServers as Record<string, unknown>)
      : {};
  servers.coldstart = entry;
  config.mcpServers = servers;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2) + '\n');
  return existed ? 'updated' : 'created';
}

/** Remove an existing `[mcp_servers.coldstart]` table (and any sub-tables) from
 *  TOML text, so we can append a fresh one without duplicating. Conservative:
 *  drops the header line and everything until the next top-level `[` or EOF. */
export function stripCodexColdstartTable(toml: string): string {
  const lines = toml.split('\n');
  const out: string[] = [];
  let skipping = false;
  const isColdstartHeader = (l: string): boolean =>
    /^\s*\[\[?mcp_servers\.coldstart(\..*)?\]\]?\s*$/.test(l);
  const isTableHeader = (l: string): boolean => /^\s*\[\[?[^\]]+\]\]?\s*$/.test(l);
  for (const line of lines) {
    if (skipping) {
      if (isColdstartHeader(line)) continue; // a coldstart sub-table — keep skipping
      if (isTableHeader(line)) skipping = false; // a different table — stop skipping
      else continue; // body of the coldstart table — drop
    }
    if (isColdstartHeader(line)) {
      skipping = true;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/** Write `[mcp_servers.coldstart]` into `.codex/config.toml` (Codex's MCP config).
 *  Hand-rolled minimal TOML merge — no dependency: strip a prior coldstart table,
 *  then append a fresh one. Other config is preserved verbatim. */
export function wireCodexMcp(
  cwd: string,
  entry: { command: string; args: string[] },
): 'created' | 'updated' {
  const dir = path.join(cwd, '.codex');
  const filePath = path.join(dir, 'config.toml');
  const existed = fs.existsSync(filePath);
  let content = existed ? fs.readFileSync(filePath, 'utf8') : '';
  content = stripCodexColdstartTable(content).replace(/\n+$/, '');

  const args = entry.args.map((a) => JSON.stringify(a)).join(', ');
  const block = `[mcp_servers.coldstart]\ncommand = ${JSON.stringify(entry.command)}\nargs = [${args}]\n`;

  const next = content.length ? `${content}\n\n${block}` : block;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, next);
  return existed ? 'updated' : 'created';
}

// ---------------------------------------------------------------------------
// Setup routines — one per client, keyed off the chosen experience
// ---------------------------------------------------------------------------

type Experience = 'cli' | 'mcp';

/** Record the experience for the HOOKS: they write text at runtime (nudges, preguard, recall hint) and must name
 *  CLI commands or MCP tools to match the docs just written (hooks/surface.mjs reads it; no file = cli). */
export function writeSurface(cwd: string, exp: Experience): 'created' | 'updated' {
  const p = path.join(cwd, SURFACE_FILE);
  const existed = fs.existsSync(p);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify({ experience: exp }) + '\n');
  return existed ? 'updated' : 'created';
}
type Client = 'claude' | 'cursor' | 'codex' | 'other';

const FLAVOR = (exp: Experience): string => (exp === 'cli' ? 'CLI flavor' : 'MCP flavor');

/** Resolve + report the MCP entry, or null + a printed reason on failure. */
function mcpEntryOrNull(cwd: string): { command: string; args: string[] } | null {
  try {
    return mcpServerEntry(cwd);
  } catch (e) {
    out(`  (could not resolve a stable install path for the MCP server: ${e})`);
    return null;
  }
}

function reportHooks(label: string, res: 'created' | 'updated' | { error: string }): void {
  if (typeof res === 'object') out(`  ${label} — search hooks NOT wired: ${res.error}`);
  else out(`  ${label} — ${res} find/gs search hooks (PreToolUse + PostToolUse)`);
}

function setupClaude(cwd: string, exp: Experience): void {
  out(`  coldstart.md  — ${writeColdstartMd(cwd, exp)} (${FLAVOR(exp)})`);
  const imp = wireClaudeImport(cwd);
  out(`  CLAUDE.md     — ${imp === 'present' ? 'already imports @coldstart.md' : `${imp} @coldstart.md import`}`);
  if (exp === 'mcp') {
    const entry = mcpEntryOrNull(cwd);
    if (entry) {
      const r = wireJsonMcp(cwd, '.mcp.json', entry);
      out(typeof r === 'object' ? `  .mcp.json — NOT written: ${r.error}` : `  .mcp.json     — ${r} coldstart MCP server`);
    }
  }
  reportHooks('settings.json', wireClaudeHooks(cwd));
  const kb = wireClaudeKbHooks(cwd);
  out(typeof kb === 'object'
    ? `  settings.json — notebook hooks NOT wired: ${kb.error}`
    : `  settings.json — ${kb} notebook recall + capture hooks (UserPromptSubmit + Stop/SubagentStop + PreCompact)`);
  out(`  commands/     — ${wireClaudeCommand(cwd, USER_COMMANDS.capture)} /${CAPTURE_COMMAND} (capture notes on demand)`);
  out(`  commands/     — ${wireClaudeCommand(cwd, USER_COMMANDS.repair)} /${REPAIR_COMMAND} (fix notes that can't be found)`);
  removeRetiredCommand(path.join(cwd, '.claude', 'commands', `${REPAIR_ALIASES_COMMAND}.md`));
  out(`  skills/       — ${wireClaudeSeedSkill(cwd)} /${SEED_COMMAND} (one-time notebook seed)`);
}

function setupCodex(cwd: string, exp: Experience): void {
  out(`  AGENTS.md     — ${wireCodexAgents(cwd, exp)} coldstart navigation section (full ${FLAVOR(exp)} guidance inlined)`);
  if (exp === 'mcp') {
    const entry = mcpEntryOrNull(cwd);
    if (entry) out(`  config.toml   — ${wireCodexMcp(cwd, entry)} [mcp_servers.coldstart]`);
  }
  const hooks = wireCodexHooks(cwd);
  out(typeof hooks === 'object'
    ? `  hooks.json    — Codex hooks NOT wired: ${hooks.error}`
    : `  hooks.json    — ${hooks} Codex navigation + notebook hooks`);
  out(`  .agents/skills — ${wireCodexSkill(cwd, USER_COMMANDS.capture)} $${CAPTURE_COMMAND} skill (capture notes on demand)`);
  out(`  .agents/skills — ${wireCodexSkill(cwd, USER_COMMANDS.repair)} $${REPAIR_COMMAND} skill (fix notes that can't be found)`);
  removeRetiredCommand(path.join(cwd, '.agents', 'skills', REPAIR_ALIASES_COMMAND, 'SKILL.md'));
  out(`  .agents/skills — ${wireCodexSeedSkill(cwd)} $${SEED_COMMAND} skill (one-time notebook seed)`);
  if (typeof hooks !== 'object') {
    out('');
    out('  ⚠ Codex won\'t run these hooks until you trust them — untrusted hooks');
    out('    are skipped silently (no error):');
    out('    • When Codex shows "Hooks need review", choose "Trust all and');
    out('      continue". If your app never prompts, launch `codex` from a');
    out('      terminal in this repo — the prompt appears at startup there.');
    out('      Re-approve after a coldstart update changes a hook.');
    out('    • For `codex exec` automation: pass `--dangerously-bypass-hook-trust`.');
  }
}

function setupCursor(cwd: string, exp: Experience): void {
  out(`  coldstart.mdc — ${wireCursorRule(cwd, exp)} .cursor/rules rule (full ${FLAVOR(exp)} guidance inlined)`);
  if (exp === 'mcp') {
    const entry = mcpEntryOrNull(cwd);
    if (entry) {
      const r = wireJsonMcp(cwd, path.join('.cursor', 'mcp.json'), entry);
      out(typeof r === 'object' ? `  .cursor/mcp.json — NOT written: ${r.error}` : `  mcp.json      — ${r} .cursor coldstart MCP server`);
    }
  }
  const hooks = wireCursorHooks(cwd);
  out(typeof hooks === 'object'
    ? `  hooks.json    — Cursor hooks NOT wired: ${hooks.error}`
    : `  hooks.json    — ${hooks} Cursor navigation + notebook hooks`);
  out(`  commands/     — ${wireCursorCommand(cwd, USER_COMMANDS.capture)} /${CAPTURE_COMMAND} (capture notes on demand)`);
  out(`  commands/     — ${wireCursorCommand(cwd, USER_COMMANDS.repair)} /${REPAIR_COMMAND} (fix notes that can't be found)`);
  removeRetiredCommand(path.join(cwd, '.cursor', 'commands', `${REPAIR_ALIASES_COMMAND}.md`));
  out(`  commands/     — ${wireCursorSeedCommand(cwd)} /${SEED_COMMAND} (one-time notebook seed)`);
}

function setupOther(cwd: string, exp: Experience): void {
  out(`  coldstart.md  — ${writeColdstartMd(cwd, exp)} (${FLAVOR(exp)})`);
  out('');
  out('  Wire it into your client:');
  out('  1. Add coldstart.md to your client\'s rules / instructions / skill');
  out('     (whatever your app uses — point it at this file or paste its contents).');
  if (exp === 'mcp') {
    out('  2. Add the MCP server entry to your client\'s MCP config:');
    out('');
    const entry = mcpEntryOrNull(cwd);
    if (entry) {
      out('       ' + JSON.stringify({ mcpServers: { coldstart: entry } }, null, 2).split('\n').join('\n       '));
    }
  } else {
    out('  2. Make sure the `coldstart` CLI is on PATH so the agent can run');
    out('     `coldstart find` / `coldstart gs` (npm i -g @cstart/coldstart).');
  }
  out('');
  out('  Note: behavioral hooks need a supported host. coldstart ships separate');
  out('  hook implementations for Claude Code and Codex.');
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Read `--flag value` or `--flag=value` from an argv slice. */
function readFlag(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === flag) return argv[i + 1]?.trim().toLowerCase();
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1).trim().toLowerCase();
  }
  return undefined;
}

function parseExperience(v: string | undefined): Experience | undefined {
  if (v === 'cli' || v === '1') return 'cli';
  if (v === 'mcp' || v === '2') return 'mcp';
  return undefined;
}

function parseClient(v: string | undefined): Client | undefined {
  if (v === 'claude' || v === 'claude-code' || v === '1') return 'claude';
  if (v === 'cursor' || v === '2') return 'cursor';
  if (v === 'codex' || v === '3') return 'codex';
  if (v === 'other' || v === 'others' || v === '4') return 'other';
  return undefined;
}

/** Init's embedder answer: Enter / 1 / y / yes → install (the recommended default); 2 / n / no → off. */
export function parseEmbedderAnswer(v: string): boolean {
  const s = v.trim().toLowerCase();
  return !(s === '2' || s === 'n' || s === 'no');
}

/** Machine-wide embedder flags. Off = the kill switch (also stops the recall gate's note embeddings, which need no
 *  opt-in): a "No" that still downloaded the model on the first prompt would not mean No. */
function setEmbedder(on: boolean): void {
  const off = disabledFlagPath(), en = enabledFlagPath();
  fs.mkdirSync(path.dirname(off), { recursive: true });
  if (on) { fs.rmSync(off, { force: true }); fs.writeFileSync(en, 'enabled by `coldstart init`\n'); }
  else { fs.writeFileSync(off, 'disabled by `coldstart init`\n'); fs.rmSync(en, { force: true }); }
}

/** The embedder line of init's status block: this repo's vectors, read from the daemon (started here if needed). */
async function embedderStatusLine(cwd: string): Promise<string> {
  if (embedderOff()) return 'off (turn on: `coldstart init --embedder`)';
  if (embedderDisabled()) return 'not installed: notes only, no code-file ranking (`coldstart init --embedder`)';
  // Registers this repo and starts the daemon: a re-init saves no new index, so nothing else would wake it.
  await notifyEmbedder('sketches-saved', cwd, getCacheDir(cwd)).catch(() => null);
  const root = path.resolve(cwd);
  let st: any = null;
  for (let i = 0; i < 10; i++) {
    st = await embedRequest({ op: 'status' }, { connectMs: 200, budgetMs: 500 });
    if (st?.repos?.[root]) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!st) return 'installed · starting in the background (`coldstart embed status`)';
  const m = st.model ?? {};
  const model = m.status === 'downloading' && m.total
    ? `model downloading ${Math.round((m.have ?? 0) / 1048576)}/${Math.round(m.total / 1048576)} MB`
    : `model ${m.status ?? 'loading'}`;
  const r = st.repos?.[root];
  const done = !!r && r.total > 0 && r.done >= r.total;
  const repo = r ? `this repo ${r.done}/${r.total} vectors${done ? ' (done)' : ''}` : 'this repo queued';
  return `installed · ${model} · ${repo}${done ? '' : ' · continues in the background (`coldstart embed status`)'}`;
}

export async function runInit(): Promise<void> {
  const cwd = process.cwd();
  const argv = process.argv.slice(3); // tokens after `init`

  let experience = parseExperience(readFlag(argv, '--experience'));
  let client = parseClient(readFlag(argv, '--client'));
  // Storage default is private (notebook gitignored); --commit-notebook opts in
  // to committing .raw so the notebook can be shared with the team.
  const commitNotebook = argv.includes('--commit-notebook');
  // The embedder is per MACHINE (one daemon serves every repo). --embedder / --no-embedder decide it without asking;
  // otherwise an interactive init asks (step 3 below); a non-interactive one leaves it as it is.
  // (docs/embedder-daemon-design.md Decision 3)
  let embedder: boolean | undefined =
    argv.includes('--no-embedder') ? false : argv.includes('--embedder') ? true : undefined;

  out('');
  out('coldstart init');
  out(DIVIDER);

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const ask = async (q: string): Promise<string> => (await rl.question(q)).trim().toLowerCase();

  if (!experience) {
    out('');
    out('How will the agent invoke coldstart?');
    out('');
    out('  1  CLI  (recommended)  — runs `coldstart find` / `coldstart gs` (shell)');
    out('  2  MCP                 — calls the `find` / `gs` MCP tools (no shell)');
    out('');
    experience = parseExperience(await ask('Choose [1/2]: ')) ?? 'cli';
  }

  if (!client) {
    out('');
    out('Which client are you wiring coldstart into?');
    out('');
    out('  1  Claude Code  — rules import + find/gs hooks');
    out('  2  Cursor       — rules + navigation/notebook hooks');
    out('  3  Codex        — rules + navigation/notebook hooks');
    out('  4  Other        — coldstart.md + wiring directions');
    out('');
    client = parseClient(await ask('Choose [1/2/3/4]: ')) ?? 'other';
  }

  if (embedder === undefined && process.stdin.isTTY) {
    const now = embedderOff() ? 'off' : embedderDisabled() ? 'not installed' : 'installed';
    out('');
    out(`Install the embedder? (highly recommended)  [this machine: ${now}]`);
    out('');
    out('  1  Yes (recommended)  — a local model (downloaded once, runs in the background) ranks notes');
    out('                          and code files by meaning, so `kb search` can answer questions');
    out('  2  No                 — keyword ranking only; turn it on later with `coldstart init --embedder`');
    out('');
    out('  Applies to every repo on this machine.');
    out('');
    embedder = parseEmbedderAnswer(await ask('Choose [1/2]: '));
  }

  rl.close();
  if (embedder !== undefined) setEmbedder(embedder);
  out('');

  switch (client) {
    case 'claude':
      setupClaude(cwd, experience);
      break;
    case 'cursor':
      setupCursor(cwd, experience);
      break;
    case 'codex':
      setupCodex(cwd, experience);
      break;
    default:
      setupOther(cwd, experience);
  }
  out(`  surface.json  — ${writeSurface(cwd, experience)} (hooks name ${experience === 'mcp' ? 'MCP tools' : 'CLI commands'})`);

  // The notebook is always set up (files + git wiring). Claude and Codex hooks
  // are wired by their client setup above; Cursor/other use the explicit CLI.
  setupNotebook(cwd, commitNotebook);

  // Build the index now, while the user is here at setup, and BLOCK until it
  // lands. ensureKeeper only spawns the detached keeper and returns immediately,
  // so init used to exit mid-walk: the agent's very first `find` hit a cache
  // miss, printed "keeper is still building this repo", and fell back to grep —
  // a first impression of coldstart not working. Waiting here costs setup a few
  // seconds once and makes the first lookup genuinely instant.
  // Best-effort in every failure direction: a spawn failure, a slow repo, or a
  // timeout all still leave a wired repo whose first query builds lazily.
  out('');
  out('Indexing this repo — the first lookup will be instant.');
  await ensureKeeper(cwd);
  const waited = await waitForKeeperCache(cwd, undefined, 180_000, (m) => out(m));
  if (waited === 'ready') {
    out('Index ready.');
    // Existing notebook (a re-init / upgrade), now that the sidecar the backfill
    // reads is guaranteed built. Fresh notebooks have nothing to fix (no-op).
    // Same mechanism `kb repair` runs — see repair.ts for why this is safe to
    // do without agent judgment (single-character notes only, never overrides
    // existing symbols).
    const { mechanicalSymbolRepair } = await import('./kb/repair.js');
    const backfilled = await mechanicalSymbolRepair(cwd);
    if (backfilled.fixed.length) {
      out(`Backfilled anchor symbols on ${backfilled.fixed.length} existing note${backfilled.fixed.length === 1 ? '' : 's'} from the code index.`);
    }
  } else if (waited === 'no-keeper') {
    out('Could not start the background indexer — your first lookup will build it instead.');
  } else {
    out('Still indexing (large repo) — it will finish in the background.');
  }

  out('');
  out('Status');
  out(`  Index      ${waited === 'ready' ? 'ready' : waited === 'no-keeper' ? 'not built yet (builds on the first lookup)' : 'building in the background (`coldstart status`)'}`);
  out(`  Embedder   ${await embedderStatusLine(cwd)}`);

  out('');
  out(DIVIDER);
  out('Done. Full docs: https://github.com/AkashGoenka/coldstart');
  out('To remove coldstart from this repo later: coldstart unwire');
  out('');
}
