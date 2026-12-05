/**
 * The keeper notices a git commit. Before 2026-12-05 nothing watched .git: a commit that changed no working-tree
 * file (a commit of already-patched edits, every notebook-only commit) left the cache stamped with the old head, and
 * every find/gs/recall paid the 12 s HEAD-drift wait (src/keeper.ts waitForCacheHead) until the next source edit.
 * src/git-head-watch.ts + IndexManager.checkGitHead.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex } from '../src/index.js';
import { IndexManager } from '../src/index-manager.js';
import { saveCachedIndex, getCacheDir } from '../src/cache/disk-cache.js';
import { watchGitHead } from '../src/git-head-watch.js';

let root: string;
let cacheDir: string;
let manager: IndexManager | null = null;
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, stdio: 'pipe' }).toString().trim();
const head = (cwd = root) => git(cwd, 'rev-parse', 'HEAD');
const metaHead = () => (JSON.parse(fs.readFileSync(path.join(getCacheDir(root, cacheDir), 'meta.json'), 'utf-8')) as { gitHead: string }).gitHead;
const write = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
};
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

async function startKeeper(): Promise<IndexManager> {
  const index = await buildIndex(root, [], [], true);
  await saveCachedIndex(index, cacheDir);
  const m = new IndexManager(index, () => buildIndex(root, [], [], true), cacheDir, false, true);
  m.startWatching();
  await new Promise((r) => setTimeout(r, 200)); // let fs.watch settle
  return m;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-head-')));
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-head-cache-'));
  git(root, 'init', '-q', '-b', 'main');
  write('src/a.ts', 'export const a = 1;\n');
  write('src/b.ts', "import { a } from './a';\nexport const b = a;\n");
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
});
afterEach(async () => {
  manager?.stopWatching();
  manager = null;
  // Windows: a closed fs.watch releases its directory handle on a LATER event-loop turn, and a git child the keeper
  // started may still hold the dir → EBUSY. rmSync's retries block the loop, so the handle never frees; yield, then
  // retry asynchronously.
  await new Promise((r) => setTimeout(r, 100));
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  await fs.promises.rm(cacheDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

describe('keeper follows git HEAD', () => {
  it('a commit that changes no indexed file (notebook-only) stamps the new head within seconds', async () => {
    manager = await startKeeper();
    const before = head();
    expect(metaHead()).toBe(before);
    write('notes.txt', 'not indexed\n');
    git(root, 'add', 'notes.txt');
    git(root, 'commit', '-qm', 'notes');
    const after = head();
    // Well under the 5 s save debounce: this is the head-only path, not a save.
    expect(await waitFor(() => metaHead() === after, 3000)).toBe(true);
    expect(manager.getContext().index.gitHead).toBe(after);
  });

  it('committing edits the keeper already patched stamps the head without a re-patch', async () => {
    // The edit is in the index before the keeper watches — the state long after the watcher patched and saved it.
    // (Editing while it watches races the watcher's own 5 s save against the HEAD event, and either may stamp.)
    write('src/a.ts', 'export const a = 2;\n');
    manager = await startKeeper();
    git(root, 'commit', '-qam', 'edit a');
    const after = head();
    expect(await waitFor(() => metaHead() === after, 3000)).toBe(true);
  });

  it('a checkout that rewrites indexed files patches them BEFORE the head is stamped', async () => {
    git(root, 'checkout', '-q', '-b', 'side');
    write('src/a.ts', 'export const a = 1;\nexport function onlyOnSide() { return 42; }\n');
    git(root, 'commit', '-qam', 'side');
    const side = head();
    git(root, 'checkout', '-q', 'main');
    manager = await startKeeper();

    // Record, every 20 ms, whether meta says "side" while the index still lacks side's content.
    let staleStamp = false;
    const probe = setInterval(() => {
      try {
        if (metaHead() === side) {
          const a = manager!.getContext().index.files.get('src/a.ts');
          if (!a?.symbols.some((s) => s.name === 'onlyOnSide')) staleStamp = true;
        }
      } catch { /* meta mid-rename */ }
    }, 20);
    try {
      git(root, 'checkout', '-q', 'side');
      expect(await waitFor(() => metaHead() === side, 12000)).toBe(true);
    } finally {
      clearInterval(probe);
    }
    expect(staleStamp).toBe(false);
    expect(manager.getContext().index.files.get('src/a.ts')!.symbols.some((s) => s.name === 'onlyOnSide')).toBe(true);
  }, 20000);
});

describe('watchGitHead', () => {
  it('fires for a commit inside a linked worktree (its .git is a file pointing elsewhere)', async () => {
    const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-head-wt-')));
    fs.rmdirSync(wt);
    git(root, 'worktree', 'add', '-q', '-b', 'wt', wt);
    let fired = 0;
    const stop = watchGitHead(wt, () => { fired++; });
    try {
      await new Promise((r) => setTimeout(r, 200));
      fs.writeFileSync(path.join(wt, 'x.txt'), 'x');
      git(wt, 'add', 'x.txt');
      git(wt, 'commit', '-qm', 'wt commit');
      expect(await waitFor(() => fired > 0, 3000)).toBe(true);
    } finally {
      stop();
      git(root, 'worktree', 'remove', '--force', wt);
    }
  });

  it('is a no-op outside a git repo', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-head-plain-'));
    try {
      const stop = watchGitHead(plain, () => { throw new Error('must not fire'); });
      stop();
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
