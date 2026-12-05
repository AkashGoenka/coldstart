/**
 * Wakes the keeper when git HEAD moves: a commit, checkout, pull, reset, rebase.
 *
 * The repo watcher (src/watcher.ts) only sees indexed source files, so a
 * commit — which changes no working-tree file — went unnoticed: the cache
 * stayed stamped with the old head and every reader paid the 12 s HEAD-drift
 * wait (src/keeper.ts waitForCacheHead) until some source file was edited.
 *
 * Watches two non-recursive directories of the REAL git dir (resolved with
 * `git rev-parse --absolute-git-dir`, so a worktree — whose `.git` is a file
 * pointing elsewhere — gets its own HEAD and reflog):
 *   - `<gitdir>/logs/`  → `logs/HEAD` is appended on every HEAD move,
 *     including a commit on the checked-out branch (HEAD itself is untouched).
 *   - `<gitdir>/`       → `HEAD` is rewritten on a checkout / detach.
 * Watching the directories, not the files, survives git's lock-and-rename
 * writes. With no reflog dir (reflog disabled, or no commit yet) a 15 s poll
 * of HEAD stands in. The callback only says "look again" — the caller re-reads
 * HEAD and decides; spurious calls are cheap and expected.
 */
import { watch, existsSync, type FSWatcher } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { getGitHead } from './indexer/git.js';

const DEBOUNCE_MS = 300;
const POLL_MS = 15_000;

export function resolveGitDir(rootDir: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: rootDir, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).toString().trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Returns a stop function. Not a git repo → a no-op watcher. */
export function watchGitHead(rootDir: string, onMove: () => void): () => void {
  const gitDir = resolveGitDir(rootDir);
  if (!gitDir) return () => {};

  let timer: ReturnType<typeof setTimeout> | null = null;
  const fire = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; onMove(); }, DEBOUNCE_MS);
  };

  const watchers: FSWatcher[] = [];
  const watchDir = (dir: string): boolean => {
    try {
      const w = watch(dir, { recursive: false }, (_e, name) => {
        // Windows/macOS can deliver a null name — treat as "maybe HEAD".
        if (!name || name === 'HEAD') fire();
      });
      w.on('error', () => { /* dir vanished (repo deleted) — the poll or nothing */ });
      watchers.push(w);
      return true;
    } catch {
      return false;
    }
  };

  watchDir(gitDir);
  const logsDir = join(gitDir, 'logs');
  const reflogWatched = existsSync(logsDir) && watchDir(logsDir);

  let poll: ReturnType<typeof setInterval> | null = null;
  if (!reflogWatched) {
    let last: string | null = null;
    poll = setInterval(() => {
      void getGitHead(rootDir).then((h) => {
        if (last !== null && h !== last) onMove();
        last = h;
      });
    }, POLL_MS);
    poll.unref?.();
  }

  return () => {
    if (timer) clearTimeout(timer);
    if (poll) clearInterval(poll);
    for (const w of watchers) w.close();
  };
}
