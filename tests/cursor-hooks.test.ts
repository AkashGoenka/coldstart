import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findNudgeStatePath } from "../hooks/nudge-state-path.mjs";

// Hooks prefer CLAUDE_PROJECT_DIR; under Claude Code it is inherited and points at
// the REAL repo. Clear it so spawned hooks only see the fixture root.
delete process.env.CLAUDE_PROJECT_DIR;
// @ts-expect-error plain-JS hook module, no types
import nudge from '../hooks/cursor-nudge-handler.mjs';
// @ts-expect-error plain-JS hook module, no types
import preguard from '../hooks/cursor-preguard-handler.mjs';
import { appendRecord } from '../src/kb/raw-log.js';
import { CAPTURE_SENTINEL } from '../hooks/capture-sentinel.mjs';

const ELICIT = fileURLToPath(new URL('../hooks/cursor-kb-elicit.mjs', import.meta.url));
const RECALL = fileURLToPath(new URL('../hooks/cursor-kb-recall.mjs', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/cursor-hooks/', import.meta.url));

let root: string;
let sid: string;
let seq = 0;
const stateFile = () => findNudgeStatePath(sid);
const gen = () => `gen-${process.pid}-${seq}-${Math.random().toString(36).slice(2, 8)}`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-cursor-hooks-'));
  // A real coldstart repo: hooks only capture where init (or kb write) has been.
  fs.mkdirSync(path.join(root, '.coldstart'), { recursive: true });
  fs.writeFileSync(path.join(root, '.coldstart', '.coldstartignore'), '');
  sid = `cursor-hook-${process.pid}-${++seq}`;
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stateFile(), { force: true });
  // per-turn capture markers this test may have written (state marker now
  // shares the unified coldstart-kb- prefix; the per-turn dedupe marker stays
  // cursor-specific — see cursor-kb-elicit.mjs)
  for (const f of fs.readdirSync(os.tmpdir())) {
    if ((f.startsWith('coldstart-kb-') || f.startsWith('coldstart-cursor-kb-turn-')) && f.includes(String(process.pid))) {
      fs.rmSync(path.join(os.tmpdir(), f), { force: true });
    }
  }
});

/** Copy a fixture transcript into the temp root with __ROOT__ resolved. */
function transcript(name: string): string {
  const target = path.join(root, name);
  // JSON-escape the root — see the same helper in codex-hooks.test.ts. A raw
  // Windows `C:\Users\…` spliced into a JSONL string literal is invalid JSON,
  // so the transcript parsed as empty and the hook emitted nothing.
  const source = fs.readFileSync(path.join(FIXTURES, name), 'utf8')
    .replaceAll('__ROOT__', JSON.stringify(root).slice(1, -1));
  fs.writeFileSync(target, source);
  return target;
}

function run(script: string, payload: Record<string, unknown>): string {
  return execFileSync('node', [script], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000,
  });
}

describe('Cursor navigation hook contracts', () => {
  it('postToolUse registers a successful Shell find and preToolUse denies its reordered repeat', () => {
    // A Shell `coldstart find` (Cursor's terminal tool is "Shell", not "Bash").
    expect(nudge({
      session_id: sid, tool_name: 'Shell',
      tool_input: { command: 'coldstart find graph restore' },
      tool_output: 'src/app.py: restoreGraph',
    })).toBeNull();

    // Reordered terms → same canonical key → denied, in Cursor's envelope.
    const denied = preguard({
      session_id: sid, tool_name: 'Shell',
      tool_input: { command: 'coldstart find restore graph' },
    });
    expect(denied?.permission).toBe('deny');
    expect(denied?.agent_message).toContain('ALREADY run');
  });

  it('an MCP coldstart find is deduped against the CLI find (surface-agnostic)', () => {
    expect(nudge({
      session_id: sid, tool_name: 'mcp_coldstart_find',
      tool_input: { query: 'graph restore' },
      tool_output: 'src/app.py',
    })).toBeNull();
    const denied = preguard({
      session_id: sid, tool_name: 'Shell',
      tool_input: { command: 'coldstart find graph restore' },
    });
    expect(denied?.permission).toBe('deny');
  });

  it('malformed or unrelated input fails open', () => {
    expect(preguard({})).toBeNull();
    expect(nudge({ session_id: sid, tool_name: 'Read', tool_input: {} })).toBeNull();
  });
});

describe('Cursor transcript capture', () => {
  it('stop is a silent v5 tick: Reads become evidence, grep paths never do', () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.py'), 'def restoreGraph(): pass\n');
    fs.writeFileSync(path.join(root, 'src/old.py'), 'x = 1\n');
    fs.writeFileSync(path.join(root, 'src/helper.py'), 'def restoreGraph(): pass\n');
    const output = run(ELICIT, {
      session_id: sid, generation_id: gen(), loop_count: 0, workspace_roots: [root],
      transcript_path: transcript('main-transcript.jsonl'), hook_event_name: 'stop',
    });
    expect(output.trim()).toBe(''); // v5: no first-stop fire — evidence recorded, stop allowed
    const marker = JSON.parse(
      fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(marker.files['src/app.py'].reads).toBe(1);  // turn 2 Read
    expect(marker.files['src/old.py'].reads).toBe(1);  // turn 1 Read — unprocessed evidence counts
    expect(marker.files['src/helper.py']).toBeUndefined(); // Shell grep = mention, filtered
  });

  // A subagent is never asked for notes (2026-12-05); its own transcript's evidence is still recorded in its marker.
  it('subagentStop records agent_transcript_path evidence (not the main transcript) and stays silent', () => {
    fs.mkdirSync(path.join(root, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'lib/util.ts'), 'export const useful = true;\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.py'), 'def restoreGraph(): pass\n');
    const output = run(ELICIT, {
      session_id: sid, generation_id: gen(), loop_count: 0, workspace_roots: [root],
      transcript_path: transcript('main-transcript.jsonl'),
      agent_transcript_path: transcript('subagent-transcript.jsonl'),
      hook_event_name: 'subagentStop', subagent_id: `agent-${seq}`,
    });
    expect(output.trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-agent-${seq}.json`), 'utf8'));
    expect(Object.keys(marker.files)).toContain('lib/util.ts');
    expect(Object.keys(marker.files)).not.toContain('src/app.py');
  });

  it('loop_count > 0 fails open (never loops on its own followup_message)', () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.py'), 'y\n');
    const output = run(ELICIT, {
      session_id: sid, generation_id: gen(), loop_count: 1, workspace_roots: [root],
      transcript_path: transcript('main-transcript.jsonl'), hook_event_name: 'stop',
    });
    expect(output.trim()).toBe('');
  });

  it('missing transcript fails open', () => {
    const output = run(ELICIT, {
      session_id: sid, generation_id: gen(), loop_count: 0, workspace_roots: [root],
      transcript_path: null, hook_event_name: 'stop',
    });
    expect(output.trim()).toBe('');
  });
});

describe('Cursor notebook recall', () => {
  it('beforeSubmitPrompt injects matching notes and arms the navigation state', () => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/app.py'), 'def restoreGraph(): pass\n');
    appendRecord(root, {
      id: 'restore-flow', type: 'lesson', op: 'put', kind: 'rule',
      title: 'Graph restore ownership', body: 'restoreGraph owns graph restore.',
      anchors: [{ path: 'src/app.py' }],
    });
    const output = run(RECALL, {
      session_id: sid, workspace_roots: [root],
      hook_event_name: 'beforeSubmitPrompt', prompt: 'Where does graph restore happen?',
    });
    expect(output).toContain('additional_context');
    expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).seen_find).toBe(true);
  });

  it('a /capture-notes prompt (CAPTURE_SENTINEL) runs on-demand capture itself, with the real session id — no terminal round-trip needed', () => {
    // Cursor's own Stop hook accumulates evidence under the UNIFIED marker
    // (coldstart-kb-<sid>-main.json, shared with Claude/Codex as of 2026-08-06
    // — a Cursor-only prefix here is exactly the bug this test guards: manual
    // capture always ran the SHARED kb-elicit.mjs --manual, which could never
    // see evidence filed under a host-specific prefix).
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/widget.py'), 'def widget(): pass\n');
    const convo = path.join(root, 'conv.jsonl');
    fs.writeFileSync(convo, [
      JSON.stringify({ role: 'assistant', message: { content: [
        { type: 'tool_use', name: 'Read', input: { path: path.join(root, 'src/widget.py') } },
      ] } }),
      JSON.stringify({ type: 'turn_ended', status: 'success' }),
    ].join('\n') + '\n');
    run(ELICIT, {
      session_id: sid, generation_id: gen(), loop_count: 0, workspace_roots: [root],
      transcript_path: convo, hook_event_name: 'stop',
    });

    // The prompt IS /capture-notes: its command body carries the sentinel.
    const output = run(RECALL, {
      session_id: sid, workspace_roots: [root], hook_event_name: 'beforeSubmitPrompt',
      prompt: `${CAPTURE_SENTINEL}\nRun this in the terminal: ...`,
    });
    const parsed = JSON.parse(output);
    expect(parsed.additional_context).toContain('**Notebook capture point.**');
    expect(parsed.additional_context).toContain('src/widget.py');
  });
});
