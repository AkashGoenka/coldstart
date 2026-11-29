import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { findNudgeStatePath } from '../hooks/nudge-state-path.mjs';

delete process.env.CLAUDE_PROJECT_DIR;
// @ts-expect-error plain-JS hook module, no types
import handle from '../hooks/nudge-handler.mjs';
import { appendRecord } from '../src/kb/raw-log.js';
import { kbAsk, renderAskPage, type AskResult } from '../src/kb/ask.js';

/**
 * The agent-facing `kb search` page (src/kb/ask.ts) and the nudges that point at it. vitest runs with the embedder
 * OFF (COLDSTART_EMBEDDER=0), so kbAsk ranks notes by BM25 only here; the embedding/fusion path is covered by the
 * eval (~/coldstart-rag/scripts/eval-ask1/shipped.ts), not by unit tests.
 */
let root: string;
const readLog = (name: string) => {
  const p = path.join(root, '.coldstart', 'notebook', '.metrics', `${name}.jsonl`);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ask-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function seedNotebook() {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/manager.ts'), 'export function patchOrRebuild() {}\n');
  fs.writeFileSync(path.join(root, 'src/theme.css'), '.btn { color: red }\n');
  appendRecord(root, {
    id: 'keeper-patch-vs-rebuild', type: 'file', op: 'put', path: 'src/manager.ts',
    title: 'src/manager.ts', summary: 'Keeper state machine: decides between patching the index and a full rebuild after a branch switch.',
    anchors: [{ path: 'src/manager.ts', symbols: ['patchOrRebuild'] }],
  } as any);
  appendRecord(root, {
    id: 'button-colours', type: 'file', op: 'put', path: 'src/theme.css',
    title: 'src/theme.css', summary: 'Button colours for the marketing site.', anchors: [{ path: 'src/theme.css' }],
  } as any);
}

describe('kbAsk (agent kb search)', () => {
  it('a question ranks the matching note first and logs one ask-log line', async () => {
    seedNotebook();
    const a = await kbAsk(root, null, 'how does the keeper decide between patching and a rebuild', {});
    expect(a.notes?.hits[0]?.note.id).toBe('keeper-patch-vs-rebuild');
    expect(a.state.notes).toBe('bm25'); // embedder off under vitest → no embedding list to fuse
    const log = readLog('ask-log');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ surface: 'cli', shape: 'question' });
    expect(log[0].notes[0]).toBe('keeper-patch-vs-rebuild');
  });

  it('a names-only query is routed as names (no embeddings), and the surface is recorded', async () => {
    seedNotebook();
    await kbAsk(root, null, 'patchOrRebuild', { surface: 'mcp' });
    expect(readLog('ask-log')[0]).toMatchObject({ surface: 'mcp', shape: 'names' });
  });

  it('no notebook → files-only page, and the log never creates .coldstart/', async () => {
    const a = await kbAsk(root, null, 'how does the keeper decide between patching and a rebuild', {});
    expect(a.notes).toBeNull();
    expect(renderAskPage(a)).toContain('No notebook in this repo yet: files only.');
    expect(fs.existsSync(path.join(root, '.coldstart'))).toBe(false);
  });
});

describe('renderAskPage', () => {
  const base = (files: AskResult['files'], fstate: AskResult['state']['files']): AskResult => ({
    query: 'q', notes: null, files, ms: 1,
    state: { notes: 'none', files: fstate, bm25: [], embedding: [], fused: [] },
  });
  const f = (p: string, defines: string[] = []) => ({ path: p, lexRank: 1, lexScore: 1, defines });

  it('re-ranked files carry no caveat; defined terms are named', () => {
    const page = renderAskPage(base([f('src/a.ts', ['coinId'])], { ranker: 'reranked' }));
    expect(page).toContain('# Code files for: q\n');
    expect(page).toContain('1. src/a.ts  defines: coinId');
  });

  it('lexical files say why: embedder off points at init --embedder', () => {
    const page = renderAskPage(base([f('src/a.ts')], { ranker: 'lexical', reason: 'embedder-not-opted-in' }));
    expect(page).toContain('lexical only: embedder off, `coldstart init --embedder`');
  });

  it('a names-only query is lexical by design and carries no caveat', () => {
    expect(renderAskPage(base([f('src/a.ts')], { ranker: 'lexical', reason: 'identifier-query' }))).not.toContain('lexical only');
  });
});

describe('spiral nudge → kb search', () => {
  let sid: string;
  const saved = process.env.COLDSTART_EMBEDDER;
  beforeEach(() => { sid = `kb-ask-${process.pid}-${Math.floor(performance.now() * 1000)}`; });
  afterEach(() => {
    fs.rmSync(findNudgeStatePath(sid), { force: true });
    if (saved === undefined) delete process.env.COLDSTART_EMBEDDER; else process.env.COLDSTART_EMBEDDER = saved;
  });
  const bash = (command: string, out: string) =>
    handle({ session_id: sid, cwd: root, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: out, stderr: '' } });
  const spiral = () => {
    bash('coldstart find keeper rebuild', 'src/manager.ts');
    let last: any = null;
    for (let i = 1; i <= 3; i++) last = bash(`grep -rn "token${i}" lib/`, `lib/f${i}.ts:1: token${i}`);
    return last?.hookSpecificOutput?.additionalContext ?? '';
  };

  it('embedder installed: suggests a kb search question (with the grep pattern) and logs the nudge', () => {
    seedNotebook();
    process.env.COLDSTART_EMBEDDER = '1';
    const text = spiral();
    expect(text).toContain('this is the spiral');
    expect(text).toContain('coldstart kb search "<what you want to know about token3');
    const log = readLog('nudge-log');
    expect(log.at(-1)).toMatchObject({ detector: 'spiral-ask', suggestsKbSearch: true, pattern: 'token3' });
  });

  it('embedder off: keeps the find wording (a question ranks files worse without re-rank)', () => {
    seedNotebook();
    process.env.COLDSTART_EMBEDDER = '0';
    const text = spiral();
    expect(text).toContain('this is the spiral');
    expect(text).not.toContain('kb search');
    expect(readLog('nudge-log').at(-1)).toMatchObject({ detector: 'spiral', suggestsKbSearch: false });
  });

  it('no notebook: the nudge still fires but nothing is written under .coldstart/', () => {
    process.env.COLDSTART_EMBEDDER = '1';
    expect(spiral()).toContain('this is the spiral');
    expect(fs.existsSync(path.join(root, '.coldstart'))).toBe(false);
  });
});

describe('kb search nudge on every host (Claude, Codex, Cursor → Codex handler)', () => {
  const saved = process.env.COLDSTART_EMBEDDER;
  afterEach(() => { if (saved === undefined) delete process.env.COLDSTART_EMBEDDER; else process.env.COLDSTART_EMBEDDER = saved; });
  for (const host of ['claude', 'codex', 'cursor'] as const) {
    it(`${host}: embedder on → the spiral suggests kb search and the nudge is logged`, async () => {
      seedNotebook();
      process.env.COLDSTART_EMBEDDER = '1';
      const mod: any = host === 'claude' ? await import('../hooks/nudge-handler.mjs')
        : host === 'codex' ? await import('../hooks/codex-nudge-handler.mjs') : await import('../hooks/cursor-nudge-handler.mjs');
      const session_id = `${host}-${Math.random().toString(36).slice(2)}`;
      let text = '';
      const calls: [string, string][] = [['coldstart find keeper rebuild', 'src/manager.ts'],
        ['grep -rn foo lib/', 'lib/a.ts:1: foo'], ['rg bar lib/', 'lib/b.ts:1: bar'], ['grep -rn baz lib/', 'lib/c.ts:1: baz']];
      for (const [command, out] of calls) {
        const payload = host === 'cursor'
          ? { session_id, tool_name: 'Shell', tool_input: { command }, tool_output: out, workspace_roots: [root] }
          : { session_id, tool_name: 'Bash', tool_input: { command }, tool_response: out, cwd: root };
        const r: any = mod.default(payload);
        text = r?.hookSpecificOutput?.additionalContext ?? r?.additional_context ?? text;
      }
      fs.rmSync(findNudgeStatePath(session_id), { force: true });
      expect(text).toContain('coldstart kb search');
      expect(readLog('nudge-log').some((e) => e.suggestsKbSearch && e.session === session_id)).toBe(true);
    });
  }
});
