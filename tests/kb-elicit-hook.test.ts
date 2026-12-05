import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * kb-elicit.mjs v5 contract (2026-07-17): the always-fire gate is GONE.
 * Stops feed per-file evidence records into the trigger state machine; most
 * stops exit silently. Fires are descent/cap (non-blocking: pending
 * file for kb-recall to deliver) or head-drift (blocking). SubagentStop
 * stays a one-shot block. Tested by spawning the real hook with fixture
 * transcripts, exactly as Claude Code would.
 */
const HOOK = fileURLToPath(new URL('../hooks/kb-elicit.mjs', import.meta.url));

// Run under Claude Code, the test process inherits CLAUDE_PROJECT_DIR = the REAL
// repo, and the hook would capture into its notebook. Tests opt in per call.
delete process.env.CLAUDE_PROJECT_DIR;

let root: string;
let transcript: string;
let sid = '';
let n = 0;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-elicit-'));
  // A real coldstart repo: hooks only capture where init (or kb write) has been.
  fs.mkdirSync(path.join(root, '.coldstart'), { recursive: true });
  fs.writeFileSync(path.join(root, '.coldstart', '.coldstartignore'), '');
  transcript = path.join(root, 'transcript.jsonl');
  sid = `elicit-test-${process.pid}-${++n}`;
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const f of fs.readdirSync(os.tmpdir())) {
    if (f.includes(sid)) fs.rmSync(path.join(os.tmpdir(), f), { force: true });
  }
});

let toolId = 0;
/** assistant tool_use line + its confirming tool_result (v5 drops unconfirmed calls). */
function turn(tools: Array<{ name: string; input: Record<string, unknown> }>): string[] {
  const uses = tools.map((t) => ({ type: 'tool_use', id: `t${++toolId}`, name: t.name, input: t.input }));
  return [
    JSON.stringify({ type: 'assistant', message: { content: uses } }),
    ...uses.map((u) => JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: u.id, is_error: false }] },
    })),
  ];
}

/** Like turn(), but stamped — the hook places the resume boundary by timestamp. */
function turnAt(ts: string, tools: Array<{ name: string; input: Record<string, unknown> }>): string[] {
  const uses = tools.map((t) => ({ type: 'tool_use', id: `t${++toolId}`, name: t.name, input: t.input }));
  return [
    JSON.stringify({ type: 'assistant', timestamp: ts, message: { content: uses } }),
    ...uses.map((u) => JSON.stringify({
      type: 'user',
      timestamp: ts,
      message: { content: [{ type: 'tool_result', tool_use_id: u.id, is_error: false }] },
    })),
  ];
}

/** Stamp a past fire in the durable metrics log (the marker's twin). */
function recordFire(ts: string): void {
  const dir = path.join(root, '.coldstart', 'notebook', '.metrics');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'capture.jsonl'),
    JSON.stringify({ ts, event: 'fire', reason: 'descent', mode: 'inject', session: sid, files: 3 }) + '\n');
}

/** Append lines to the session transcript and invoke one Stop. */
function stop(lines: string[], opts: { event?: string; aid?: string; transcriptPath?: string; cwd?: string; projectDir?: string } = {}): string {
  const tp = opts.transcriptPath ?? transcript;
  fs.appendFileSync(tp, lines.length ? lines.join('\n') + '\n' : '');
  const payload = JSON.stringify({
    session_id: sid,
    agent_id: opts.aid,
    cwd: opts.cwd ?? root,
    transcript_path: transcript,
    ...(opts.aid ? { agent_transcript_path: tp } : {}),
    hook_event_name: opts.event ?? 'Stop',
  });
  const env = opts.projectDir ? { ...process.env, CLAUDE_PROJECT_DIR: opts.projectDir } : process.env;
  return execFileSync('node', [HOOK], { input: payload, encoding: 'utf8', timeout: 30000, env });
}

function pendingFile(): string {
  return path.join(os.tmpdir(), `coldstart-kb-pending-${sid}.json`);
}

function seed(files: string[]): void {
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), 'x = 1\n');
  }
}

describe('kb-elicit v5 trigger', () => {
  it('a first-stop read NEVER fires — evidence is recorded, the stop is allowed', () => {
    seed(['src/app.py']);
    const out = stop(turn([{ name: 'Read', input: { file_path: path.join(root, 'src/app.py'), offset: 10, limit: 40 } }]));
    expect(out.trim()).toBe(''); // silent tick
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(marker.files['src/app.py'].reads).toBe(1);
    expect(fs.existsSync(pendingFile())).toBe(false);
  });

  it('a cwd that drifts OUT of the repo cannot admit a foreign file into the worklist', () => {
    seed(['src/app.py']);
    const markerPath = path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`);
    // stop 1: a normal in-repo read freezes root = the repo (recorded in the marker).
    stop(turn([{ name: 'Read', input: { file_path: path.join(root, 'src/app.py') } }]));
    const m1 = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(m1.root).toBe(root);
    expect(m1.files['src/app.py'].reads).toBe(1);

    // stop 2: the shell has cd'd clean out of the repo (e.g. into ~/.claude/…/memory)
    // and edited a private file there. Its absolute path is OUTSIDE the frozen root,
    // so it must be dropped — never stripped to a repo-relative-looking "MEMORY.md".
    const foreign = path.join(os.tmpdir(), `not-the-repo-${sid}`, 'MEMORY.md');
    stop(turn([{ name: 'Edit', input: { file_path: foreign } }]), { cwd: path.dirname(foreign) });
    const m2 = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(m2.root).toBe(root); // frozen root held against the drifted cwd
    expect(m2.files['MEMORY.md']).toBeUndefined();
    expect(Object.keys(m2.files)).toEqual(['src/app.py']);
  });

  it('CLAUDE_PROJECT_DIR wins over a drifted cwd on the FIRST stop — a fake repo dir is never adopted', () => {
    // Session 9dde39a0 (2026-11-11): the first stop ran with cwd = the auto-memory dir,
    // which already carried a stray .coldstart/notebook/ (made by the hook's own log
    // mkdir in an earlier session), so root froze there and only memory files reached
    // the worklist. With the launch dir known, the cwd must not matter.
    seed(['src/app.py']);
    fs.mkdirSync(path.join(root, '.coldstart', 'notebook'), { recursive: true });
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), `fake-memory-${sid}-`));
    // Make the drifted cwd a REAL-looking repo, so only the env precedence can save us.
    fs.mkdirSync(path.join(fake, '.coldstart', 'notebook'), { recursive: true });
    fs.writeFileSync(path.join(fake, '.coldstart', 'notebook', 'okf.yaml'), 'coldstart_kb: 1\n');
    const memo = path.join(fake, 'MEMORY.md');
    fs.writeFileSync(memo, '# memo\n');
    try {
      stop(turn([
        { name: 'Edit', input: { file_path: memo } },
        { name: 'Read', input: { file_path: path.join(root, 'src/app.py') } },
      ]), { cwd: fake, projectDir: path.join(root, 'src') });
      const m = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
      expect(m.root).toBe(root); // walked up from the launch subdir, not the cwd
      expect(Object.keys(m.files)).toEqual(['src/app.py']);
      expect(fs.existsSync(path.join(fake, '.coldstart', 'kb-hook.log'))).toBe(false);
      expect(fs.existsSync(path.join(fake, '.coldstart', 'notebook', '.metrics'))).toBe(false);
    } finally {
      fs.rmSync(fake, { recursive: true, force: true });
    }
  });

  it('a dir with only a bare .coldstart/notebook is NOT a repo: the stop skips and creates nothing', () => {
    // The 2026-08-09 origin: no repo found → the hook adopted the raw cwd and its own
    // log mkdir made <memory>/.coldstart/notebook/, which later passed as a repo.
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), `fake-memory-${sid}-`));
    fs.mkdirSync(path.join(fake, '.coldstart', 'notebook'), { recursive: true });
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), `plain-dir-${sid}-`));
    const memo = path.join(fake, 'MEMORY.md');
    fs.writeFileSync(memo, '# memo\n');
    try {
      for (const cwd of [fake, plain]) {
        const out = stop(turn([{ name: 'Edit', input: { file_path: memo } }]), { cwd });
        expect(out.trim()).toBe('');
      }
      expect(fs.existsSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`))).toBe(false);
      expect(fs.existsSync(path.join(fake, '.coldstart', 'notebook', '.metrics'))).toBe(false);
      expect(fs.existsSync(path.join(plain, '.coldstart'))).toBe(false);
    } finally {
      fs.rmSync(fake, { recursive: true, force: true });
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it('arm on volume, fire on descent → pending file for next-prompt delivery, stop never blocked', () => {
    const files = ['src/a1.py', 'src/a2.py', 'src/a3.py', 'src/a4.py', 'src/a5.py', 'src/b1.py', 'src/b2.py', 'src/b3.py', 'src/b4.py'];
    seed(files);
    // stop 1: 5 reads → active, under threshold
    expect(stop(files.slice(0, 5).map((f) => turn([{ name: 'Read', input: { file_path: path.join(root, f) } }])).flat()).trim()).toBe('');
    // stop 2: 4 more → armed
    expect(stop(files.slice(5).map((f) => turn([{ name: 'Read', input: { file_path: path.join(root, f) } }])).flat()).trim()).toBe('');
    // stops 3-4: quiet → descent
    expect(stop([]).trim()).toBe('');
    const out4 = stop([]);
    expect(out4.trim()).toBe(''); // NON-blocking: no stdout even on fire
    expect(fs.existsSync(pendingFile())).toBe(true);
    const pending = JSON.parse(fs.readFileSync(pendingFile(), 'utf8'));
    expect(pending.reason).toBe('descent');
    expect(pending.payload).toContain('Notebook capture point');
    expect(pending.payload).toContain('src/a1.py');
    expect(pending.payload).toContain('DECIDE FIRST');
    expect(pending.payload).toContain('WORKLIST');
    expect(pending.payload).toContain('FLOWS');
    expect(pending.payload).toContain('continue with the user\'s request');
  });

  it('mention-only contact (grep/scripts) records nothing and can never arm', () => {
    seed(['lib/util.ts']);
    const out = stop(turn([{ name: 'Bash', input: { command: `grep -rn "foo" lib/util.ts && node lib/util.ts` } }]));
    expect(out.trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(marker.files['lib/util.ts']).toBeUndefined(); // mentions are filtered before the trigger
  });

  it('bash reads count; nonexistent shell tokens are ignored; .coldstartignore\'d files are out', () => {
    seed(['lib/util.ts', 'package.json']);
    const out = stop(turn([{ name: 'Bash', input: { command: `cat lib/util.ts package.json && sed -n '1,5p' lib/missing.ts` } }]));
    expect(out.trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(marker.files['lib/util.ts'].reads).toBe(1);
    expect(marker.files['lib/missing.ts']).toBeUndefined();
    expect(marker.files['package.json']).toBeUndefined(); // default-ignored
  });

  it('.coldstart/ internals never count', () => {
    fs.mkdirSync(path.join(root, '.coldstart'), { recursive: true });
    fs.writeFileSync(path.join(root, '.coldstart/kb-hook.log'), 'log\n');
    const out = stop(turn([{ name: 'Read', input: { file_path: path.join(root, '.coldstart/kb-hook.log') } }]));
    expect(out.trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(Object.keys(marker.files)).toEqual([]);
  });

  it('manual git commit (HEAD drift) fires a BLOCKING capture with the ≥2-file floor', () => {
    seed(['src/one.py', 'src/two.py']);
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git(['init', '-q']);
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base']);
    // stop 1: two files read; HEAD fingerprint recorded
    expect(stop([
      ...turn([{ name: 'Read', input: { file_path: path.join(root, 'src/one.py') } }]),
      ...turn([{ name: 'Read', input: { file_path: path.join(root, 'src/two.py') } }]),
    ]).trim()).toBe('');
    // manual commit outside the transcript
    git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'manual']);
    // stop 2: drift observed → instant blocking fire
    const out = stop([]);
    const res = JSON.parse(out);
    expect(res.decision).toBe('block');
    expect(res.reason).toContain('src/one.py');
    expect(res.reason).toContain('then stop');
  });

  it('a /compact-shrunk transcript is reprocessed, not silently skipped', () => {
    const before = Array.from({ length: 10 }, (_, i) => `src/before${i}.py`);
    seed([...before, 'src/after.py']);
    const markerPath = path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`);
    // stop 1: a long turn grows the transcript well past a handful of lines.
    expect(stop(before.map((f) => turn([{ name: 'Read', input: { file_path: path.join(root, f) } }])).flat()).trim()).toBe('');
    const bigLineCount = JSON.parse(fs.readFileSync(markerPath, 'utf8')).lineCount;
    expect(bigLineCount).toBeGreaterThan(15);
    // /compact replaces the transcript with a much SHORTER compacted version —
    // its length is now well below the stored offset.
    fs.writeFileSync(transcript, JSON.stringify({ type: 'summary', summary: 'compacted' }) + '\n');
    // stop 2: a real edit lands in the post-compact transcript.
    expect(stop(turn([{ name: 'Edit', input: { file_path: path.join(root, 'src/after.py') } }])).trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    // Without the shrink guard, slice(bigLineCount) is empty and this edit is lost.
    expect(marker.files['src/after.py']?.edits).toBe(1);
  });

  it('a fresh marker meeting a LARGE transcript with NO fire on record replays it in full', () => {
    // The 2026-09-19 fix. The tmp marker is swept every few days; the transcript
    // survives. The old rule read "> 400 lines" as "already accounted for" and
    // snapped the offset to the END, discarding every read since the sweep — which
    // is a LONG SINGLE TASK, not stale history (62 of 121 transcripts in this repo
    // pass 400 lines in one sitting). Nothing was ever offered for this session, so
    // nothing may be skipped.
    seed(Array.from({ length: 210 }, (_, i) => `src/hist${i}.py`));
    const histTurns = Array.from({ length: 210 }, (_, i) =>
      turn([{ name: 'Read', input: { file_path: path.join(root, `src/hist${i}.py`) } }])).flat();
    fs.writeFileSync(transcript, histTurns.join('\n') + '\n');
    expect(histTurns.length).toBeGreaterThan(400);
    const markerPath = path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`);
    expect(fs.existsSync(markerPath)).toBe(false); // fresh: no marker on disk

    stop([]); // process the already-large transcript
    const m = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    expect(m.files['src/hist0.py']?.reads).toBe(1);   // recorded, NOT discarded
    expect(m.files['src/hist209.py']?.reads).toBe(1);
    expect(m.lineCount).toBe(histTurns.length);
  });

  it('a fresh marker resumes from the last FIRE on record, not from the top', () => {
    // capture.jsonl survives the sweep that ate the marker, and a fire is the one
    // event meaning "these files were put in front of the agent". Work before that
    // stamp was offered; work after it never was.
    seed(['src/before.py', 'src/after.py']);
    recordFire('2026-09-10T12:00:00.000Z');
    fs.writeFileSync(transcript, [
      ...turnAt('2026-09-10T11:00:00.000Z', [{ name: 'Read', input: { file_path: path.join(root, 'src/before.py') } }]),
      ...turnAt('2026-09-11T09:00:00.000Z', [{ name: 'Read', input: { file_path: path.join(root, 'src/after.py') } }]),
    ].join('\n') + '\n');

    stop([]);
    const m = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(m.files['src/after.py']?.reads).toBe(1);  // never offered → captured
    expect(m.files['src/before.py']).toBeUndefined(); // already offered → skipped
  });

  it('a fire on record but NO timestamps to place it replays rather than skipping', () => {
    // Fail-safe direction: if the boundary cannot be located, losing unasked work
    // is the worse error, so replay.
    seed(['src/notime.py']);
    recordFire('2026-09-10T12:00:00.000Z');
    fs.writeFileSync(transcript,
      turn([{ name: 'Read', input: { file_path: path.join(root, 'src/notime.py') } }]).join('\n') + '\n');

    stop([]);
    const m = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(m.files['src/notime.py']?.reads).toBe(1);
  });

  it('a genuine first Stop with a small transcript still records evidence (not baselined)', () => {
    // Guard the guard: a real new session's first turn is tiny and must process.
    seed(['src/small.py']);
    const out = stop(turn([{ name: 'Read', input: { file_path: path.join(root, 'src/small.py') } }]));
    expect(out.trim()).toBe('');
    const marker = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`), 'utf8'));
    expect(marker.files['src/small.py']?.reads).toBe(1); // recorded, NOT baselined away
  });
});

// Since 2026-12-05 a subagent is never asked for notes: its task comes from the parent, and in the JMRI seed run none
// of the 15/16 subagents that got the prompt wrote a note. Its evidence is still recorded in its own marker.
const subMarker = (aid: string) => JSON.parse(fs.readFileSync(path.join(os.tmpdir(), `coldstart-kb-${sid}-${aid}.json`), 'utf8'));

describe('kb-elicit SubagentStop (records evidence, never asks for notes)', () => {
  it('stays silent but records the sub\'s own reads from its own transcript', () => {
    seed(['src/zebra_loader.py']);
    const aid = 'agent42';
    const subDir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subTranscript = path.join(subDir, `agent-${aid}.jsonl`);
    fs.writeFileSync(transcript, ''); // parent transcript exists but is empty
    const out = stop(turn([{ name: 'Read', input: { file_path: path.join(root, 'src/zebra_loader.py') } }]),
      { event: 'SubagentStop', aid, transcriptPath: subTranscript });
    expect(out.trim()).toBe('');
    expect(Object.keys(subMarker(aid).files)).toEqual(['src/zebra_loader.py']);
    const out2 = stop([], { event: 'SubagentStop', aid, transcriptPath: subTranscript });
    expect(out2.trim()).toBe('');
  });

  it('finds the sub\'s transcript at the nested path (workflows/...) and records its reads, silently', () => {
    seed(['src/nested_agent_work.py']);
    const aid = 'agent_nested_123';
    const nestedSubDir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents', 'workflows', 'wf_test');
    fs.mkdirSync(nestedSubDir, { recursive: true });
    const nestedSubTranscript = path.join(nestedSubDir, `agent-${aid}.jsonl`);
    fs.writeFileSync(transcript, ''); // parent transcript exists but is empty

    // Invoke the hook with a payload that does NOT include agent_transcript_path.
    // This forces the recursive derivation logic to run.
    fs.appendFileSync(nestedSubTranscript,
      turn([{ name: 'Read', input: { file_path: path.join(root, 'src/nested_agent_work.py') } }]).join('\n') + '\n');
    const payload = JSON.stringify({
      session_id: sid,
      agent_id: aid,
      cwd: root,
      transcript_path: transcript,
      // Intentionally NOT setting agent_transcript_path here — forces derivation
      hook_event_name: 'SubagentStop',
    });
    const out = execFileSync('node', [HOOK], { input: payload, encoding: 'utf8', timeout: 30000 });

    expect(out.trim()).toBe('');
    expect(Object.keys(subMarker(aid).files)).toEqual(['src/nested_agent_work.py']);
  });

  it('silently skip a SubagentStop from a compaction agent (acompact-*)', () => {
    seed(['src/some_file.py']);
    const aid = 'acompact_abc123def456';
    const subDir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subTranscript = path.join(subDir, `agent-${aid}.jsonl`);
    fs.writeFileSync(transcript, '');
    // Create the transcript file even though it shouldn't be processed
    fs.writeFileSync(subTranscript,
      turn([{ name: 'Read', input: { file_path: path.join(root, 'src/some_file.py') } }]).join('\n') + '\n');

    const payload = JSON.stringify({
      session_id: sid,
      agent_id: aid,
      cwd: root,
      transcript_path: transcript,
      agent_transcript_path: subTranscript,
      hook_event_name: 'SubagentStop',
    });
    const out = execFileSync('node', [HOOK], { input: payload, encoding: 'utf8', timeout: 30000 });

    // Should exit silently with no stdout
    expect(out.trim()).toBe('');

    // Verify no capture file was created
    expect(fs.existsSync(pendingFile())).toBe(false);
  });
});

/**
 * `--manual` (#84): the /capture-notes command fires the SAME capture flow on
 * demand, bypassing only the trigger score gate. The host names the invoking
 * session (`--session`, from Claude's ${CLAUDE_SESSION_ID}) when it can; capture
 * resolves THAT session's marker under --root. Hosts with no session-id variable
 * on their command surface (Cursor, Codex, #132 follow-up) pass none — capture
 * falls back to the sole main-agent marker under root when exactly one exists,
 * and refuses only when 2+ sessions make it ambiguous, never guessing wrong.
 */
describe('kb-elicit --manual (on-demand capture)', () => {
  const markerPath = (): string => path.join(os.tmpdir(), `coldstart-kb-${sid}-main.json`);

  function writeMarker(files: Record<string, { edits?: number; reads?: number; captured?: boolean }>): void {
    fs.writeFileSync(markerPath(), JSON.stringify({
      v: 2, stop: 3, activeStops: 2, quietRun: 0, armed: false, fires: 0, lineCount: 10, head: '',
      files: Object.fromEntries(Object.entries(files).map(([rel, f]) => [rel, {
        reads: f.reads ?? 1, edits: f.edits ?? 0, gs: 0, firstStop: 1, lastStop: 1,
        lastEditActive: 1, retouches: 0, captured: f.captured ?? false, fresh: false,
      }])),
    }));
  }

  const manual = (): string =>
    execFileSync('node', [HOOK, '--manual', '--root', root, '--session', sid], { encoding: 'utf8', timeout: 30000 });

  const worklistPath = (): string => path.join(root, '.coldstart', 'notebook', `.worklist-${sid}-main.json`);
  /** Simulate a REAL prior fire's durable worklist artifact (buildCapturePayload
   *  always writes one) — tests that hand-seed `captured: true` without going
   *  through a real fire need this so "worklist still exists" reflects reality. */
  function seedWorklist(files: string[]): void {
    fs.mkdirSync(path.dirname(worklistPath()), { recursive: true });
    fs.writeFileSync(worklistPath(), JSON.stringify({ ts: Date.now(), sid, aid: 'main', files: files.map((p) => ({ path: p, tier: 'read', needsNote: true })), wrote: [] }));
  }

  it('falls back to the sole marker under root when no session is passed (Cursor/Codex have none)', () => {
    seed(['src/a.ts']);
    writeMarker({ 'src/a.ts': { edits: 2 } });
    const out = execFileSync('node', [HOOK, '--manual', '--root', root], { encoding: 'utf8', timeout: 30000 });
    expect(out).toContain('WORKLIST');
    expect(out).toContain('src/a.ts');
  });

  it('refuses to guess when two sessions both have evidence under root', () => {
    seed(['src/a.ts', 'src/b.ts']);
    writeMarker({ 'src/a.ts': { edits: 2 } });
    const otherSid = `${sid}-other`;
    fs.writeFileSync(path.join(os.tmpdir(), `coldstart-kb-${otherSid}-main.json`), JSON.stringify({
      v: 2, stop: 1, activeStops: 1, quietRun: 0, armed: false, fires: 0, lineCount: 1, head: '',
      files: { 'src/b.ts': { reads: 1, edits: 0, gs: 0, firstStop: 1, lastStop: 1, lastEditActive: 1, retouches: 0, captured: false, fresh: false } },
    }));
    try {
      const out = execFileSync('node', [HOOK, '--manual', '--root', root], { encoding: 'utf8', timeout: 30000 });
      expect(out).toContain('Multiple sessions');
      expect(out).not.toContain('WORKLIST');
    } finally {
      fs.rmSync(path.join(os.tmpdir(), `coldstart-kb-${otherSid}-main.json`), { force: true });
    }
  });

  it('fires the full checklist for uncaptured files, below the arm threshold', () => {
    seed(['src/a.ts', 'src/b.ts']);
    writeMarker({ 'src/a.ts': { edits: 2 }, 'src/b.ts': { reads: 1 } });

    const out = manual();
    expect(out).toContain('**Notebook capture point.**');
    // The manual envelope names the user's own invocation.
    expect(out).toContain('/capture-notes');
    expect(out).toContain('WORKLIST');
    expect(out).toContain('src/a.ts');
    expect(out).toContain('src/b.ts');
  });

  it('says nothing-new when every worked file is a read-only already-captured file', () => {
    seed(['src/a.ts']);
    // Read-only + already offered, and its worklist is still live → re-listing
    // on demand is just noise.
    writeMarker({ 'src/a.ts': { reads: 3, captured: true } });
    seedWorklist(['src/a.ts']);

    const out = manual();
    expect(out).toContain('already captured');
    expect(out).not.toContain('WORKLIST');
  });

  it('recovers a captured read-only file whose durable worklist artifact is gone (hand-deleted or a failed write)', () => {
    seed(['src/a.ts']);
    // Captured by a past fire, but NO worklist file exists for this session —
    // the only live copy of that checklist is gone, so this is the sole path
    // back to it. (Reported 2026-08-06: deleting .worklist-*.json/.md by hand
    // left the files it named uncoverable forever.)
    writeMarker({ 'src/a.ts': { reads: 3, captured: true } });

    const out = manual();
    expect(out).toContain('WORKLIST');
    expect(out).toContain('src/a.ts');
  });

  it('re-lists EDITED files even when a prior automatic fire marked them captured (Bug 1)', () => {
    seed(['src/fix.ts', 'src/helper.ts', 'src/read.ts']);
    // The session edited two files (the fix + a brand-new helper) and read one.
    // An earlier AUTOMATIC fire already offered — and thus captured=true'd — all
    // three. The edited ones are the highest-value notes and must still appear.
    writeMarker({
      'src/fix.ts': { edits: 3, captured: true },
      'src/helper.ts': { edits: 1, captured: true },
      'src/read.ts': { reads: 2, captured: true },
    });
    seedWorklist(['src/fix.ts', 'src/helper.ts', 'src/read.ts']);

    const out = manual();
    expect(out).toContain('WORKLIST');
    expect(out).toContain('src/fix.ts');
    expect(out).toContain('src/helper.ts');
    // Read-only + already-captured stays excluded (offered once, low value).
    expect(out).not.toContain('src/read.ts');
    // Most-worked leads: the 3× fix outranks the 1× helper.
    expect(out.indexOf('src/fix.ts')).toBeLessThan(out.indexOf('src/helper.ts'));
  });

  it('explains itself when the repo has no capture evidence yet', () => {
    // No marker whose files resolve under this root.
    const out = manual();
    expect(out).toContain('No notebook-capture evidence');
    expect(out).not.toContain('WORKLIST');
  });

  it('marks the files it listed captured, so the next AUTOMATIC fire does not re-ask', () => {
    seed(['src/a.ts', 'src/b.ts']);
    writeMarker({ 'src/a.ts': { edits: 2 }, 'src/b.ts': { reads: 1 } });

    const out = manual();
    expect(out).toContain('src/a.ts');
    expect(out).toContain('src/b.ts');

    const after = JSON.parse(fs.readFileSync(markerPath(), 'utf8'));
    expect(after.files['src/a.ts'].captured).toBe(true);
    expect(after.files['src/b.ts'].captured).toBe(true);

    // The read-only file, now captured, drops out of a second manual run; the
    // edited file stays in scope (an explicit capture always shows this
    // session's changes).
    const second = manual();
    expect(second).toContain('src/a.ts');
    expect(second).not.toContain('src/b.ts');
  });

  it('touches ONLY captured — manual capture cannot perturb automatic firing', () => {
    seed(['src/a.ts']);
    writeMarker({ 'src/a.ts': { edits: 2 } });
    const before = JSON.parse(fs.readFileSync(markerPath(), 'utf8'));

    manual();

    // The trigger's timing counters decide WHEN capture fires. Manual capture
    // changes only WHAT is still outstanding, so every one of them must survive
    // untouched — that is the real guarantee, not byte-equality of the marker.
    const after = JSON.parse(fs.readFileSync(markerPath(), 'utf8'));
    for (const k of ['v', 'stop', 'activeStops', 'stopsSinceFire', 'quietRun', 'armed', 'fires', 'lineCount', 'head']) {
      expect(after[k]).toEqual(before[k]);
    }
    // Per-file evidence is untouched apart from the capture flag itself.
    const { captured: _c1, ...restBefore } = before.files['src/a.ts'];
    const { captured: _c2, ...restAfter } = after.files['src/a.ts'];
    expect(restAfter).toEqual(restBefore);
  });
});
