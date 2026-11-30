/**
 * Head-drift fires the BLOCKING capture only when HEAD moved through a commit. A checkout or pull (often in
 * another terminal) used to block every open session at score 5 (2026-11-30). hooks/elicit-core.mjs headMovedByCommit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gitHead, headMovedByCommit } from '../hooks/elicit-core.mjs';

let dir: string;
const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' }).toString();
const commit = (name: string) => { writeFileSync(join(dir, name), name); git('add', name); git('commit', '-qm', name); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hd-'));
  git('init', '-q', '-b', 'main');
  commit('a');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('headMovedByCommit', () => {
  it('a new commit is a boundary', () => {
    const old = gitHead(dir);
    commit('b');
    expect(headMovedByCommit(dir, old)).toBe(true);
  });

  it('an amend and a revert are boundaries', () => {
    let old = gitHead(dir);
    git('commit', '-q', '--amend', '-m', 'a2');
    expect(headMovedByCommit(dir, old)).toBe(true);
    commit('b'); old = gitHead(dir);
    git('revert', '--no-edit', 'HEAD');
    expect(headMovedByCommit(dir, old)).toBe(true);
  });

  it('a branch switch is NOT a boundary', () => {
    git('checkout', '-q', '-b', 'side'); commit('s');
    git('checkout', '-q', 'main'); const old = gitHead(dir);
    git('checkout', '-q', 'side');
    expect(headMovedByCommit(dir, old)).toBe(false);
  });

  it('a fast-forward pull/merge of ONE commit is NOT a boundary (its parent is the old HEAD, so a parent check would misfire)', () => {
    git('checkout', '-q', '-b', 'side'); commit('s');
    git('checkout', '-q', 'main'); const old = gitHead(dir);
    git('merge', '-q', '--ff-only', 'side');
    expect(headMovedByCommit(dir, old)).toBe(false);
  });

  it('a reset is NOT a boundary', () => {
    commit('b'); const old = gitHead(dir);
    git('reset', '-q', '--hard', 'HEAD~1');
    expect(headMovedByCommit(dir, old)).toBe(false);
  });

  it('commit then checkout between two stops still counts the commit', () => {
    git('checkout', '-q', '-b', 'side'); commit('s');
    git('checkout', '-q', 'main'); const old = gitHead(dir);
    commit('b');
    git('checkout', '-q', 'side'); // HEAD ends on neither old nor the commit
    expect(gitHead(dir)).not.toBe(old);
    expect(headMovedByCommit(dir, old)).toBe(true);
  });

  it("can't tell (not a git repo / old head unknown) → true, the old behavior", () => {
    const notGit = mkdtempSync(join(tmpdir(), 'ng-'));
    try { expect(headMovedByCommit(notGit, 'deadbeef')).toBe(true); } finally { rmSync(notGit, { recursive: true, force: true }); }
    expect(headMovedByCommit(dir, '0'.repeat(40))).toBe(true);
  });
});
