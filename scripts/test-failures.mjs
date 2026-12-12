#!/usr/bin/env node
// Run vitest and print ONLY what failed: one block per failing test (file › test name, then the error), then a
// one-line summary. Exit code = vitest's (0 = all green). Built for agents: vitest's normal output is thousands of
// lines and grepping it for the failure kept missing it.
//
//   npm run test:failures                      # whole suite
//   npm run test:failures -- tests/foo.test.ts # any vitest args pass through
//   TEST_FAILURE_LINES=80 npm run test:failures  # longer error excerpts (default 25 lines each)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const maxLines = Number(process.env.TEST_FAILURE_LINES ?? 25);
const dir = mkdtempSync(join(tmpdir(), 'cs-test-failures-'));
const out = join(dir, 'report.json');
const started = Date.now();
const run = spawnSync(
  process.execPath,
  ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', `--outputFile=${out}`, ...process.argv.slice(2)],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 },
);
const secs = ((Date.now() - started) / 1000).toFixed(0);

if (!existsSync(out)) {
  // vitest died before writing a report (config error, crash): show its own tail instead.
  console.log(`vitest wrote no report (exit ${run.status}). Last output:\n`);
  console.log(`${run.stdout ?? ''}\n${run.stderr ?? ''}`.trim().split('\n').slice(-40).join('\n'));
  rmSync(dir, { recursive: true, force: true });
  process.exit(run.status || 1);
}

const report = JSON.parse(readFileSync(out, 'utf8'));
rmSync(dir, { recursive: true, force: true });
const clip = (s) => {
  // Stack frames inside vitest/node internals say nothing about the failure — keep only the repo's own frames.
  const lines = String(s).replace(/\x1b\[[0-9;]*m/g, '').split('\n')
    .filter((l) => !/^\s+at .*(node_modules\/|node:internal|<anonymous>)/.test(l));
  return lines.length > maxLines ? [...lines.slice(0, maxLines), `  … ${lines.length - maxLines} more lines`].join('\n') : lines.join('\n');
};

let failed = 0;
for (const file of report.testResults ?? []) {
  const rel = relative(process.cwd(), file.name);
  const bad = (file.assertionResults ?? []).filter((t) => t.status === 'failed');
  // A file can fail with no failing test (import error, hook crash): its message is on the file.
  if (bad.length === 0 && file.status === 'failed') {
    failed++;
    console.log(`✗ ${rel} (file failed to run)\n${clip(file.message || '(no message)')}\n`);
  }
  for (const t of bad) {
    failed++;
    const name = [...(t.ancestorTitles ?? []), t.title].join(' › ');
    const ms = t.duration != null ? ` (${Math.round(t.duration)} ms)` : '';
    console.log(`✗ ${rel} › ${name}${ms}\n${clip((t.failureMessages ?? []).join('\n') || '(no message)')}\n`);
  }
}

const s = report;
console.log(
  `${failed === 0 && run.status === 0 ? 'PASS' : 'FAIL'}: ${s.numFailedTests ?? 0} failed, ${s.numPassedTests ?? 0} passed, `
  + `${s.numPendingTests ?? 0} skipped (${s.numTotalTestSuites ?? '?'} suites, ${s.numFailedTestSuites ?? 0} failed) in ${secs}s`,
);
process.exit(run.status ?? 1);
