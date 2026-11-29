/**
 * Session facts + note vectors (hooks/session-facts.mjs) and the prompt-time recall core (src/retrieve/recall.ts)
 * that uses them. The learned gate these facts were fitted for is gone; the facts now feed recall's decision matrix,
 * so their transcript rules stay pinned here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { appendRecord } from '../src/kb/raw-log.js';
import { kbSearch } from '../src/kb/search.js';
import { renderIds } from '../src/kb/store.js';
import { parseTranscript, sessionFacts, readActiveNotes, cleanBody } from '../hooks/session-facts.mjs';
import { recall, decide, wantsFiles, promptContext, orientMoment, type RecallCandidate, type RecallMemory } from '../src/retrieve/recall.js';

const ROOT = '/repo';
const line = (o: Record<string, unknown>) => JSON.stringify(o);
const user = (ts: string, text: string) => line({ type: 'user', timestamp: ts, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text }] } });
const asst = (ts: string, content: unknown[]) => line({ type: 'assistant', timestamp: ts, isSidechain: false, message: { role: 'assistant', content } });
const read = (p: string) => ({ type: 'tool_use', name: 'Read', input: { file_path: p } });

const TRANSCRIPT = [
  user('2026-01-01T00:00:01Z', 'fix the keeper spawn lock'),
  line({ type: 'attachment', timestamp: '2026-01-01T00:00:02Z', attachment: { type: 'hook_additional_context', content: ['→ open: .coldstart/notebook/notes/keeper-ts-1.md'] } }),
  asst('2026-01-01T00:00:03Z', [{ type: 'text', text: 'Looking at the keeper.' }, read('/repo/src/keeper.ts')]),
  line({ type: 'user', timestamp: '2026-01-01T00:00:04Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }),
  asst('2026-01-01T00:00:05Z', [read('/repo/.coldstart/notebook/notes/keeper-ts-1.md'), read('/elsewhere/x.ts')]),
  user('2026-01-01T00:00:06Z', '<command-name>/compact</command-name>'),
  line({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-01T00:00:07Z' }),
  user('2026-01-01T00:00:08Z', 'This session is being continued from a previous conversation …'),
  user('2026-01-01T00:00:09Z', '<system-reminder>noise</system-reminder>now check the watcher'),
  asst('2026-01-01T00:00:10Z', [{ type: 'text', text: 'The watcher debounces.' }, read('/repo/src/watcher.ts')]),
].join('\n');

describe('parseTranscript', () => {
  const tx = parseTranscript(TRANSCRIPT, ROOT);

  it('keeps only prompts the human typed, with their text replies', () => {
    expect(tx.turns.map((t: any) => t.prompt)).toEqual(['fix the keeper spawn lock', 'now check the watcher']);
    expect(tx.turns[0].reply).toBe('Looking at the keeper.');
  });

  it('records compaction, shown, opened and repo-file events (other repos ignored)', () => {
    expect(tx.events.map((e: any) => `${e.kind}:${e.v ?? ''}`)).toEqual([
      'shown:keeper-ts-1', 'file:src/keeper.ts', 'opened:keeper-ts-1', 'compact:', 'file:src/watcher.ts',
    ]);
  });

  it('beforeTs cuts the stream for replay', () => {
    const cut = parseTranscript(TRANSCRIPT, ROOT, '2026-01-01T00:00:06Z');
    expect(cut.turns).toHaveLength(1);
    expect(cut.events.some((e: any) => e.kind === 'compact')).toBe(false);
  });
});

describe('sessionFacts', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-gate-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const note = { id: 'keeper-ts-1', file: 'keeper-ts-1', anchors: ['src/keeper.ts'] };

  it('facts before a compaction do not count after it', () => {
    const f = sessionFacts(parseTranscript(TRANSCRIPT, ROOT), note, root, '2026-01-01T00:00:11Z');
    expect(f).toEqual({ shown: 0, opened: 0, written: 0, since: Math.log1p(1), justComp: 0, files: 0 });
  });

  it('before the compaction: shown, opened and files are all set', () => {
    const tx = parseTranscript(TRANSCRIPT, ROOT, '2026-01-01T00:00:06Z');
    const f = sessionFacts(tx, note, root, '2026-01-01T00:00:06Z');
    expect(f).toMatchObject({ shown: 1, opened: 1, files: 1, since: Math.log1p(1), justComp: 0 });
  });

  it('justComp = first prompt after a compaction', () => {
    const tx = parseTranscript(TRANSCRIPT, ROOT, '2026-01-01T00:00:09Z');
    expect(sessionFacts(tx, note, root, '2026-01-01T00:00:09Z').justComp).toBe(1);
  });

  it('written = note created in this session with no compaction since', () => {
    const raw = path.join(root, '.coldstart', 'notebook', '.raw');
    fs.mkdirSync(raw, { recursive: true });
    fs.writeFileSync(path.join(raw, 'keeper-ts-1.jsonl'), line({ ts: '2026-01-01T00:00:03Z' }) + '\n');
    const before = parseTranscript(TRANSCRIPT, ROOT, '2026-01-01T00:00:06Z');
    expect(sessionFacts(before, note, root, '2026-01-01T00:00:06Z').written).toBe(1);
    expect(sessionFacts(parseTranscript(TRANSCRIPT, ROOT), note, root, '2026-01-01T00:00:11Z').written).toBe(0);
  });
});

describe('notes + recall', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-gate-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    for (const n of ['a', 'b', 'c']) {
      fs.writeFileSync(path.join(root, `src/${n}.ts`), `export const ${n} = 1;\n`);
      appendRecord(root, { id: `note-${n}`, type: 'lesson', op: 'put', kind: 'gotcha', title: `About ${n}`, body: `Body of ${n}, see \`src/${n}.ts\` — here.`, anchors: [{ path: `src/${n}.ts`, hash: 'sha256:000000000000' }] });
    }
    renderIds(root); // the gate reads the rendered md, as kb write leaves it
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('readActiveNotes reads id, anchors and the cleaned text', () => {
    const notes = readActiveNotes(root);
    expect(notes.map((n: any) => n.id).sort()).toEqual(['note-a', 'note-b', 'note-c']);
    const a = notes.find((n: any) => n.id === 'note-a');
    expect(a.anchors).toEqual(['src/a.ts']);
    expect(a.text).not.toContain('src/a.ts');
  });

  it('cleanBody drops Part-of links, wikilinks and backticked paths', () => {
    expect(cleanBody('x `src/a.ts` — y [[other]]\n## Part of\n- [[z]]\n## Next\nk')).toBe('x y \n\n## Next\nk');
  });

  it('kbSearch pickIds returns exactly the picks in order, deduped without backfill', async () => {
    const r = await kbSearch(root, 'anything at all', { strongOnly: true, maxResults: 3, pickIds: ['note-c', 'note-a', 'missing'] });
    expect(r.hits.map((h) => h.note.id)).toEqual(['note-c', 'note-a']);
    const d = await kbSearch(root, 'q', { strongOnly: true, maxResults: 3, pickIds: ['note-c', 'note-a'], excludeIds: new Set(['note-c']) });
    expect(d.hits.map((h) => h.note.id)).toEqual(['note-a']);
  });

  const metrics = () => {
    const p = path.join(root, '.coldstart', 'notebook', '.metrics', 'recall-log.jsonl');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  };

  it('recall skips non-human prompts (task notifications, command echoes)', async () => {
    const r = await recall(root, null, { prompt: '<task-notification>x</task-notification>', host: 'claude' });
    expect(r).toMatchObject({ notesPage: '', noteIds: [], log: { skip: 'not-human-prompt' } });
  });

  // >= 2 key terms (nouns/ids) or the prompt counts as terse; 'gotcha about a' carries the BM25 match to note-a
  const Q = 'what is the gotcha about a in the body of the keeper module';
  const after = (prompts: number, history: string[][] = [['gotcha', 'body', 'keeper', 'module']], hinted: string[] = []): RecallMemory => ({ prompts, history, hinted });

  it('orient (first prompt): shows the ranked notes, logs the decision with its facts, advances the memory', async () => {
    expect(process.env.COLDSTART_EMBEDDER).toBe('0');
    const r = await recall(root, null, { prompt: Q, host: 'claude', session: 's1' });
    expect(r.action).toBe('show');
    expect(r.noteIds[0]).toBe('note-a');
    expect(r.notesPage).toContain('About a');
    expect(r.filesBlock).toBe(''); // files need the embedder installed
    expect(r.memory.prompts).toBe(1);
    expect(r.memory.history.at(-1)).toContain('gotcha');
    const [log] = metrics();
    expect(log).toMatchObject({ host: 'claude', session: 's1', action: 'show', rule: 'orient', prompts: 0, firstPrompt: true, notesRanker: 'bm25' });
    expect(log.candidates[0]).toMatchObject({ id: 'note-a', rank: 1, picked: true, facts: { shown: 0, opened: 0, written: 0, files: 0 } });
  });

  it('terse follow-up ("pls proceed"): silent, and the engine is not even run', async () => {
    const r = await recall(root, null, { prompt: 'pls proceed', host: 'claude', memory: after(2) });
    expect(r).toMatchObject({ action: 'silent', notesPage: '', hint: '' });
    expect(metrics()[0]).toMatchObject({ rule: 'terse-follow-up', notesRanker: 'skipped' });
    expect(r.memory.prompts).toBe(3);
  });

  it('same-topic follow-up: one hint line naming the notes, nothing marked seen, never hinted twice', async () => {
    const r = await recall(root, null, { prompt: Q, host: 'codex', memory: after(1) });
    expect(r.action).toBe('hint');
    expect(r.noteIds).toEqual([]);
    expect(r.hint).toContain('"About a"');
    expect(r.hint).toContain('coldstart kb search');
    expect(r.memory.hinted).toContain('note-a');
    const again = await recall(root, null, { prompt: Q, host: 'codex', memory: r.memory });
    expect(again.hintedIds).not.toContain('note-a');
  });

  it('Cursor follow-up: a note read in the transcript is "already has" and not hinted, until a compaction resets it', async () => {
    const tp = path.join(root, 'cursor-transcript.jsonl');
    fs.writeFileSync(tp, [
      JSON.stringify({ role: 'user', message: { content: [{ type: 'text', text: `<timestamp>Sunday, Nov 29, 2099, 10:00 PM (UTC+5:30)</timestamp>\n<user_query>\n${Q}\n</user_query>` }] } }),
      JSON.stringify({ role: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { path: path.join(root, '.coldstart/notebook/notes/note-a.md') } }, { type: 'text', text: 'Read it.' }] } }),
    ].join('\n'));
    const before = await recall(root, null, { prompt: Q, host: 'cursor', transcriptPath: tp, memory: after(1) });
    const factsA = (r: typeof before) => (r.log.candidates as any[]).find((c) => c.id === 'note-a')?.facts;
    expect(factsA(before)).toMatchObject({ opened: 1, justComp: 0 });
    expect(before.hintedIds).not.toContain('note-a');
    // summarise leaves no marker in Cursor's transcript; the seen state's compaction time (recall-compact.mjs) does
    // 2099: the fixture notes are created NOW, so a past session would count them all as written this session
    const compactedAt = Date.parse('2099-11-29T16:35:00Z'); // 22:05 IST, after the read
    fs.rmSync(path.join(root, '.coldstart/notebook/.metrics/recall-log.jsonl'));
    const after_ = await recall(root, null, { prompt: Q, host: 'cursor', transcriptPath: tp, compactedAt, memory: after(1) });
    expect(factsA(after_)).toMatchObject({ opened: 0, justComp: 1 });
    expect(after_.hintedIds).toContain("note-a");
  });

  it('new topic mid-session (few known key terms): shows, like orient', async () => {
    const r = await recall(root, null, { prompt: Q, host: 'cursor', memory: after(4, [['watcher', 'debounce', 'race']]) });
    expect(r.action).toBe('show');
    expect(metrics()[0]).toMatchObject({ rule: 'new-topic', host: 'cursor' });
    expect(metrics()[0].candidates[0].facts).toBeNull(); // no transcript parsed on Cursor / Codex
  });

  it('a note the session already saw is dropped and the next one moves up', async () => {
    const r = await recall(root, null, { prompt: Q, host: 'claude', seen: ['note-a'] });
    expect(r.noteIds).not.toContain('note-a');
  });

  it('decide(): the matrix rows, pure', () => {
    const c = (id: string, type = 'file', facts: RecallCandidate['facts'] = null): RecallCandidate =>
      ({ id, title: id, type, rank: 1, score: 1, source: 'embedding', facts });
    const ctx = (o: Record<string, unknown>) => ({ prompts: 3, terse: false, overlap: 0.8, hinted: [] as string[], ...o });
    expect(decide(ctx({ prompts: 0, terse: true }), [c('a')])).toMatchObject({ action: 'show', rule: 'orient' });
    expect(decide(ctx({ terse: true }), [c('a')])).toMatchObject({ action: 'silent', rule: 'terse-follow-up' });
    expect(decide(ctx({ overlap: 0.1 }), [c('a')])).toMatchObject({ action: 'show', rule: 'new-topic' });
    expect(decide(ctx({}), [c('a'), c('b'), c('c')])).toMatchObject({ action: 'hint', ids: ['a', 'b'] });
    const f = { shown: 0, opened: 0, written: 0, since: 1, justComp: 0, files: 0 };
    // already in context: opened / written / a file note whose file was touched; a flow over touched files still hints
    expect(decide(ctx({}), [c('a', 'file', { ...f, opened: 1 }), c('b', 'file', { ...f, files: 1 })])).toMatchObject({ action: 'silent' });
    expect(decide(ctx({}), [c('fl', 'flow', { ...f, files: 1 })])).toMatchObject({ action: 'hint', ids: ['fl'] });
    expect(decide(ctx({ hinted: ['a'] }), [c('a')])).toMatchObject({ action: 'silent', rule: 'follow-up:nothing-new' });
    // a show skips what the agent already has, and with nothing left it is silent (orient and new topic alike)
    const had = c('a', 'file', { ...f, opened: 1 });
    expect(decide(ctx({ overlap: 0.1 }), [had, c('b'), c('fl', 'flow', { ...f, files: 1 })])).toMatchObject({ action: 'show', ids: ['b', 'fl'] });
    expect(decide(ctx({ overlap: 0.1 }), [had])).toMatchObject({ action: 'silent', rule: 'new-topic:nothing-new' });
    expect(decide(ctx({ prompts: 0 }), [c('w', 'file', { ...f, written: 1 })])).toMatchObject({ action: 'silent', rule: 'orient:nothing-new' });
    // a note hinted earlier can still be SHOWN when the topic changes
    expect(decide(ctx({ overlap: 0.1, hinted: ['b'] }), [c('b')])).toMatchObject({ action: 'show', ids: ['b'] });
  });

  it('promptContext / orientMoment: overlap is judged only with history and >= 3 key terms', () => {
    expect(promptContext('fix the keeper rebuild race', undefined).prompts).toBe(0);
    expect(promptContext('yes', after(2)).terse).toBe(true);
    const same = promptContext('the keeper rebuild race in the index manager', { prompts: 1, history: [['keeper', 'race', 'index', 'manager']], hinted: [] });
    expect(same.overlap).toBeGreaterThan(0.5);
    expect(orientMoment(same)).toBe(false);
    const shift = promptContext('update the site pricing page footer', { prompts: 1, history: [['keeper', 'race', 'index', 'manager']], hinted: [] });
    expect(shift.overlap).toBe(0);
    expect(orientMoment(shift)).toBe(true);
  });

  it('files are wanted only with the embedder installed, never for a slash command', () => {
    const saved = process.env.COLDSTART_EMBEDDER;
    try {
      process.env.COLDSTART_EMBEDDER = '0';
      expect(wantsFiles('why does the keeper rebuild after a branch switch')).toBe(false);
      process.env.COLDSTART_EMBEDDER = '1';
      expect(wantsFiles('why does the keeper rebuild after a branch switch')).toBe(true);
      expect(wantsFiles('/capture-notes')).toBe(false);
      expect(wantsFiles('/Users/x/src/fooBar.ts is broken')).toBe(true); // a path, not a command
    } finally { process.env.COLDSTART_EMBEDDER = saved; }
  });
});
