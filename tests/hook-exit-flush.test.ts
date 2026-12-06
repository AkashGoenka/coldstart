import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/**
 * hooks/exit-after-flush.mjs: on macOS Node writes to a pipe asynchronously, so `process.exit()` right after a large
 * `stdout.write` threw away everything past the pipe buffer, and the host got cut-off JSON (first macOS CI run, #213:
 * four hook tests failed with "Unterminated string in JSON at position 8127"). Linux and Windows pipes are synchronous,
 * so the runtime check below can only fail on macOS; the static check guards every OS.
 */
const HOOKS = path.resolve(__dirname, '../hooks');

describe('hooks exit only after stdout is flushed', () => {
  it('a 200 KB reply written through a pipe arrives whole', () => {
    const helper = pathToFileURL(path.join(HOOKS, 'exit-after-flush.mjs')).href;
    const script = `import { exitAfterFlush } from ${JSON.stringify(helper)};
process.stdout.write(JSON.stringify({ reason: "x".repeat(200000) }));
exitAfterFlush();`;
    for (let i = 0; i < 5; i++) {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', maxBuffer: 1e7 });
      expect(JSON.parse(out).reason.length).toBe(200000);
    }
  });

  it('no hook calls process.exit while a stdout write may still be queued', () => {
    const offenders: string[] = [];
    for (const f of fs.readdirSync(HOOKS).filter((n) => n.endsWith('.mjs') && n !== 'exit-after-flush.mjs')) {
      const src = fs.readFileSync(path.join(HOOKS, f), 'utf8');
      let pending: number | null = null;
      for (const m of src.matchAll(/process\.stdout\.write|process\.exit\(|exitAfterFlush\(/g)) {
        const line = src.slice(0, m.index).split('\n').length;
        if (m[0] === 'process.stdout.write') pending = line;
        else if (m[0] === 'process.exit(' && pending != null) offenders.push(`${f}:${line} (write at ${pending})`);
        else pending = null;
      }
    }
    expect(offenders).toEqual([]);
  });
});
