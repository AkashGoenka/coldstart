/**
 * hooks/host-guard.mjs — Cursor runs a repo's .claude/settings.json hooks next to its own .cursor/hooks.json, so a
 * repo wired for both ran every coldstart hook twice per Cursor event. A Claude entry point yields only when the
 * payload is Cursor's AND that hook's Cursor twin is wired. Spawns the real entry points to pin the wiring.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { isCursorInput, cursorTwinWired, yieldToCursor } from '../hooks/host-guard.mjs';

const HOOKS = path.resolve(__dirname, '..', 'hooks');
let root: string, home: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-guard-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-guard-home-'));
  fs.mkdirSync(path.join(root, '.coldstart', 'notebook', '.raw'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.coldstart', '.coldstartignore'), ''); // isColdstartRepo's marker
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

const wireCursor = (dir: string, files: string[]) => {
  fs.mkdirSync(path.join(dir, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cursor', 'hooks.json'), JSON.stringify({
    version: 1, hooks: { beforeSubmitPrompt: files.map((f) => ({ command: `node "/x/hooks/${f}"` })) },
  }));
};
const cursorIn = () => ({ conversation_id: 'c1', session_id: 'c1', workspace_roots: [root], hook_event_name: 'beforeSubmitPrompt', prompt: 'how does the keeper rebuild the index', cursor_version: '2.4' });
const claudeIn = () => ({ session_id: 's1', cwd: root, hook_event_name: 'UserPromptSubmit', prompt: 'how does the keeper rebuild the index', transcript_path: '/nope.jsonl' });

describe('host-guard', () => {
  it('Cursor payloads are recognised by Cursor-only fields; Claude payloads never', () => {
    expect(isCursorInput(cursorIn())).toBe(true);
    expect(isCursorInput({ workspace_roots: [root] })).toBe(true);
    expect(isCursorInput(claudeIn())).toBe(false);
    expect(isCursorInput(null)).toBe(false);
  });

  it('yields only when the Cursor twin of THIS hook is wired (project or user hooks.json)', () => {
    expect(yieldToCursor(cursorIn(), 'cursor-kb-recall.mjs', home)).toBe(false); // Claude-only repo: keep the Claude hook
    wireCursor(root, ['cursor-kb-elicit.mjs']);
    expect(yieldToCursor(cursorIn(), 'cursor-kb-recall.mjs', home)).toBe(false); // a different twin
    expect(yieldToCursor(cursorIn(), 'cursor-kb-elicit.mjs', home)).toBe(true);
    wireCursor(home, ['cursor-kb-recall.mjs']);
    expect(cursorTwinWired(cursorIn(), 'cursor-kb-recall.mjs', home)).toBe(true); // user-level wiring counts
    expect(yieldToCursor(claudeIn(), 'cursor-kb-elicit.mjs', home)).toBe(false); // Claude itself never yields
  });

  const run = (script: string, input: object) => spawnSync('node', [path.join(HOOKS, script)], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 20000, env: { ...process.env, HOME: home, COLDSTART_EMBEDDER: '0', CLAUDE_PROJECT_DIR: '' }, // the outer session's dir would win hookRepoRoot
  });
  const hookLog = () => { try { return fs.readFileSync(path.join(root, '.coldstart', 'kb-hook.log'), 'utf8'); } catch { return ''; } };

  it('kb-recall.mjs and kb-elicit.mjs exit silently under Cursor when the twins are wired', () => {
    wireCursor(root, ['cursor-kb-recall.mjs', 'cursor-kb-elicit.mjs']);
    const r = run('kb-recall.mjs', { ...cursorIn(), cwd: root });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    const e = run('kb-elicit.mjs', { ...cursorIn(), cwd: root, hook_event_name: 'stop' });
    expect(e.status).toBe(0);
    expect(e.stdout).toBe('');
    expect(hookLog()).toContain('SKIP cursor-runs-its-own-recall');
    expect(hookLog()).toContain('SKIP cursor-runs-its-own-capture');
  });

  it('find-preguard.mjs / find-nudge.mjs emit nothing under Cursor when their twins are wired', () => {
    wireCursor(root, ['cursor-find-preguard.mjs', 'cursor-find-nudge.mjs']);
    const tool = { ...cursorIn(), cwd: root, tool_name: 'Bash', tool_input: { command: 'coldstart find keeper' } };
    for (const s of ['find-preguard.mjs', 'find-nudge.mjs']) {
      const r = run(s, tool);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
  });
});
