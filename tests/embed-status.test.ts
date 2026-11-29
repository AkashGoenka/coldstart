/** `coldstart embed status`: the machine's repos, the current project first and marked, deleted repos hidden. */
import { describe, it, expect } from 'vitest';
import { formatStatus, currentRepo } from '../src/embed-cli.js';

const st = {
  pid: 1, rssMB: 214, model: { status: 'ready' }, threads: 4,
  repos: {
    '/w/jmri': { status: 'no-sketches', done: 0, total: 0 },
    '/w/app': { status: 'done', done: 59, total: 59 },
    '/w/app copy': { status: 'done', done: 209, total: 209 },
    '/tmp/gone': { status: 'done', done: 1, total: 1 },
  },
};
const exists = (d: string) => d !== '/tmp/gone';

describe('embed status', () => {
  it('lists every repo on disk, current project first and marked; gone repos hidden and counted', () => {
    const out = formatStatus(st, true, { cwd: '/w/app/src/x', exists }).split('\n');
    expect(out[1]).toBe('  /w/app  done  59/59 (100%)  (current project)');
    expect(out.slice(2)).toEqual([
      '  /w/jmri  nothing to embed yet (no notes or code sketches found)',
      '  /w/app copy  done  209/209 (100%)',
      '  (1 repo(s) no longer on disk, not shown)',
    ]);
  });

  it('a prefix-named sibling is not the current project ("/w/app" vs "/w/app copy")', () => {
    expect(currentRepo(['/w/app', '/w/app copy'], '/w/app copy/hooks')).toBe('/w/app copy');
    expect(currentRepo(['/w/app copy'], '/w/app')).toBe('');
  });

  it('a coldstart repo the daemon has no entry for says so, on top', () => {
    const out = formatStatus(st, true, { cwd: '/w/new', exists, currentRoot: '/w/new' }).split('\n');
    expect(out[1]).toContain('/w/new  not embedded yet  (current project)');
    expect(out.filter((l) => l.includes('(current project)'))).toHaveLength(1);
  });

  it('bold only when asked (a terminal), and no marker outside any repo', () => {
    expect(formatStatus(st, true, { cwd: '/w/app', exists, bold: true })).toContain('\x1b[1m  /w/app  done');
    expect(formatStatus(st, true, { cwd: '/elsewhere', exists })).not.toContain('current project');
  });
});
