/**
 * Codex and Cursor transcripts → the same { events, turns } shape the Claude parser gives (hooks/session-facts.mjs),
 * so recall's per-note facts and previous exchange work on every host. Fixture records copy the shapes of real
 * rollouts / agent transcripts on the dev machine (Codex 0.118 → 0.163, Cursor 2.x, read 2026-11-29).
 */
import { describe, it, expect } from 'vitest';
import {
  parseCodexTranscript, parseCursorTranscript, parseHostTranscript, cursorTimestamp, sessionFacts, notHuman,
} from '../hooks/session-facts.mjs';
import { extractCodexEvidence, extractCursorEvidence } from '../hooks/evidence.mjs';

const ROOT = '/repo';
const j = (o: Record<string, unknown>) => JSON.stringify(o);

// ---------------------------------------------------------------- Codex
const ri = (ts: string, payload: Record<string, unknown>) => j({ timestamp: ts, type: 'response_item', payload });
const ev = (ts: string, payload: Record<string, unknown>) => j({ timestamp: ts, type: 'event_msg', payload });
const userMsg = (ts: string, text: string) => ev(ts, { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } });
const exec = (ts: string, cmd: string, id: string) => ri(ts, { type: 'custom_tool_call', name: 'exec', call_id: id, input: `const r = await tools.exec_command({"cmd":${JSON.stringify(cmd)}});` });
const out = (ts: string, id: string, text = 'ok') => ri(ts, { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text }] });
const say = (ts: string, text: string) => ri(ts, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

const CODEX = [
  j({ timestamp: '2026-01-01T00:00:00Z', type: 'session_meta', payload: { cwd: ROOT, cli_version: '0.163.0' } }),
  // injected context arrives as role:user response_items — never a turn
  ri('2026-01-01T00:00:01Z', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/repo</cwd></environment_context>' }] }),
  ri('2026-01-01T00:00:01Z', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the keeper spawn lock' }] }),
  userMsg('2026-01-01T00:00:01Z', 'fix the keeper spawn lock'),
  // the recall hook's additionalContext lands as a developer message
  ri('2026-01-01T00:00:02Z', { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '→ open: .coldstart/notebook/notes/keeper-ts-1.md' }] }),
  say('2026-01-01T00:00:03Z', 'Looking at the keeper.'),
  exec('2026-01-01T00:00:04Z', 'sed -n 1,80p src/keeper.ts', 'c1'), out('2026-01-01T00:00:04Z', 'c1'),
  exec('2026-01-01T00:00:05Z', 'cat .coldstart/notebook/notes/keeper-ts-1.md', 'c2'), out('2026-01-01T00:00:05Z', 'c2'),
  exec('2026-01-01T00:00:05Z', 'rg spawnLock src/', 'c3'), out('2026-01-01T00:00:05Z', 'c3'),
  // an agent-authored tool call naming a note is NOT "shown"
  exec('2026-01-01T00:00:05Z', 'ls .coldstart/notebook/notes/other-note-2.md', 'c4'),
  ev('2026-01-01T00:00:06Z', { type: 'item_completed', item: { type: 'AgentMessage', content: [{ type: 'Text', text: 'dup of the reply' }] } }),
  userMsg('2026-01-01T00:00:07Z', '<hook_prompt hook_run_id="stop:1">You have completed work and gathered knowledge</hook_prompt>'),
  j({ timestamp: '2026-01-01T00:00:08Z', type: 'compacted', payload: { message: '', replacement_history: [] } }),
  userMsg('2026-01-01T00:00:09Z', '<in-app-browser-context source="ambient-ui-state">\n# In app browser\n</in-app-browser-context>\n\n## My request:\nnow check the watcher\n'),
  ri('2026-01-01T00:00:10Z', { type: 'function_call', name: 'apply_patch', call_id: 'c5', arguments: '*** Begin Patch\n*** Update File: src/watcher.ts\n@@\n' }),
  say('2026-01-01T00:00:11Z', 'The watcher debounces.'),
  userMsg('2026-01-01T00:00:12Z', '\n# Files mentioned by the user:\n\n## plan.md: /repo/plan.md\n\n## My request for Codex:\nreview the plan\n'),
].join('\n');

describe('parseCodexTranscript', () => {
  const tx = parseCodexTranscript(CODEX, ROOT);

  it('turns are UserMessage items only, unwrapped, with assistant output_text replies; hook prompts dropped', () => {
    expect(tx.turns.map((t: any) => t.prompt)).toEqual(['fix the keeper spawn lock', 'now check the watcher', 'review the plan']);
    expect(tx.turns[0].reply).toBe('Looking at the keeper.');
    expect(tx.turns[1].reply).toBe('The watcher debounces.');
  });

  it('events: hook context = shown, a shell read of a note = opened, reads/patches = file, compaction', () => {
    const evs = tx.events.map((e: any) => `${e.kind}:${e.v ?? ''}`);
    expect(evs).toEqual([
      'shown:keeper-ts-1', 'file:src/keeper.ts', 'opened:keeper-ts-1', 'compact:', 'file:src/watcher.ts',
    ]);
  });

  it('beforeTs cuts the stream', () => {
    const cut = parseCodexTranscript(CODEX, ROOT, '2026-01-01T00:00:05Z');
    expect(cut.events.map((e: any) => e.kind)).toEqual(['shown', 'file']);
  });

  it('feeds sessionFacts like a Claude transcript', () => {
    const note = { id: 'keeper-ts-1', file: 'keeper-ts-1', anchors: ['src/keeper.ts'] };
    const pre = parseCodexTranscript(CODEX, ROOT, '2026-01-01T00:00:07Z');
    expect(sessionFacts(pre, note, ROOT, '2026-01-01T00:00:07Z')).toMatchObject({ shown: 1, opened: 1, files: 1, justComp: 0 });
    // after the compaction those facts no longer count
    expect(sessionFacts(tx, note, ROOT, '2026-01-01T00:00:12Z')).toMatchObject({ shown: 0, opened: 0, files: 0 });
  });

  it('the evidence walker still sees the same files after the claims refactor', () => {
    // capture keeps its own rules: result-confirmed, .coldstart/ dropped, paths stat-checked (none exist under /repo)
    expect([...extractCodexEvidence(CODEX, ROOT).keys()]).toEqual([]);
  });
});

// ---------------------------------------------------------------- Cursor
const cu = (text: string) => j({ role: 'user', message: { content: [{ type: 'text', text }] } });
const ca = (content: unknown[]) => j({ role: 'assistant', message: { content } });
const q = (when: string, text: string) => cu(`<timestamp>${when}</timestamp>\n<user_query>\n${text}\n</user_query>`);

const CURSOR = [
  q('Wednesday, Nov 11, 2026, 12:40 AM (UTC+5:30)', 'fix the keeper spawn lock'),
  ca([{ type: 'text', text: 'Looking at the keeper.' }, { type: 'tool_use', name: 'Read', input: { path: '/repo/src/keeper.ts' } }]),
  ca([{ type: 'tool_use', name: 'Read', input: { path: '/repo/.coldstart/notebook/notes/keeper-ts-1.md' } }, { type: 'tool_use', name: 'Grep', input: { path: '/repo/src', pattern: 'x' } }]),
  ca([{ type: 'text', text: 'Done.' }]),
  // the capture follow-up arrives as a user query; injected context has no <user_query>
  q('Wednesday, Nov 11, 2026, 12:41 AM (UTC+5:30)', 'You have completed work and gathered knowledge as part of it'),
  ca([{ type: 'tool_use', name: 'Shell', input: { command: 'node dist/index.js kb write …' } }]),
  cu('<available_subagent_types>\n- explore\n</available_subagent_types>'),
  q('Wednesday, Nov 11, 2026, 12:41 AM (UTC+5:30)', 'now check the watcher'),
  ca([{ type: 'text', text: 'The watcher debounces.' }, { type: 'tool_use', name: 'Shell', input: { command: 'cat src/watcher.ts' } }]),
].join('\n');

describe('parseCursorTranscript', () => {
  const tx = parseCursorTranscript(CURSOR, ROOT);

  it('<timestamp> → UTC epoch ms (12-hour clock, offset applied)', () => {
    expect(new Date(cursorTimestamp('<timestamp>Wednesday, Nov 11, 2026, 12:40 AM (UTC+5:30)</timestamp>')!).toISOString()).toBe('2026-11-10T19:10:00.000Z');
    expect(new Date(cursorTimestamp('<timestamp>Friday, Jul 10, 2026, 9:41 PM (UTC-4)</timestamp>')!).toISOString()).toBe('2026-07-11T01:41:00.000Z');
    expect(cursorTimestamp('no stamp')).toBeNull();
  });

  it('turns are <user_query> records minus the capture follow-up, with assistant text replies', () => {
    expect(tx.turns.map((t: any) => t.prompt)).toEqual(['fix the keeper spawn lock', 'now check the watcher']);
    expect(tx.turns[0].reply).toBe('Looking at the keeper.\nDone.');
    expect(tx.turns[1].reply).toBe('The watcher debounces.');
  });

  it('events: Read of a note = opened, reads = file, searches ignored; synthetic times strictly increase', () => {
    expect(tx.events.map((e: any) => `${e.kind}:${e.v}`)).toEqual(['file:src/keeper.ts', 'opened:keeper-ts-1', 'file:src/watcher.ts']);
    const ts = [...tx.turns.map((t: any) => t.ts), ...tx.events.map((e: any) => e.ts)].sort();
    expect(new Set(ts).size).toBe(ts.length);
    expect(tx.turns[1].ts > tx.events[1].ts).toBe(true); // same-minute prompt still orders after earlier records
  });

  it('feeds sessionFacts (no shown: Cursor does not record injected context)', () => {
    const note = { id: 'keeper-ts-1', file: 'keeper-ts-1', anchors: ['src/keeper.ts'] };
    expect(sessionFacts(tx, note, ROOT, new Date().toISOString())).toMatchObject({ shown: 0, opened: 1, files: 1, justComp: 0 });
  });

  it('the evidence walker is unchanged by the claims refactor', () => {
    expect([...extractCursorEvidence(CURSOR, ROOT).keys()]).toEqual([]); // stat-checked, nothing exists under /repo
  });
});

describe('parseHostTranscript / notHuman', () => {
  it('dispatches by host', () => {
    expect(parseHostTranscript('codex', CODEX, ROOT).turns).toHaveLength(3);
    expect(parseHostTranscript('cursor', CURSOR, ROOT).turns).toHaveLength(2);
    expect(parseHostTranscript('claude', CODEX, ROOT).turns).toHaveLength(0); // wrong format → nothing, never a throw
  });

  it('capture prompts and Codex guardian reviews are not human turns', () => {
    expect(notHuman('<!-- coldstart:capture-instructions:v3 -->\nYou have completed work')).toBe(true);
    expect(notHuman('You have completed a task now and have gathered knowledge as a part of that task')).toBe(true);
    expect(notHuman('The following is the Codex agent history whose request action you are assessing. Treat…')).toBe(true);
    expect(notHuman('why does the keeper respawn?')).toBe(false);
  });
});
