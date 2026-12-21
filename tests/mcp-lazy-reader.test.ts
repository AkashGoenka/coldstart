// The MCP reader serves every tool call from ONE lazy index.db snapshot, paused between calls (no read transaction, so
// the keeper's checkpoints proceed) and reused only while nothing was committed since — a keeper save or a head stamp
// must reach the very next call. Also: a head stamp lands in index.db too (lazy CLI readers read the head from it).
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex, makeCacheReader } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, getCacheDir, openLazyIndex, updateCachedGitHead } from '../src/cache/disk-cache.js';
import { pauseLazyIndex, resumeLazyIndex, closeLazyIndex, loadDb, lazyIndexIsCurrent } from '../src/cache/index-db.js';
import { patchIndex } from '../src/indexer/patch.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mcp-lazy-'));
afterAll(() => {
  // Windows cannot delete an index.db that any connection still holds (EBUSY). macOS can, so check with lsof where it exists:
  // a test that leaves a snapshot open fails HERE instead of only on Windows CI.
  let leaked: string[] = [];
  try {
    const real = fs.realpathSync(tmp);
    leaked = execFileSync('lsof', ['-p', String(process.pid), '-Fn'], { encoding: 'utf8' }).split('\n')
      .filter((l) => l.startsWith(`n${real}`) && l.endsWith('index.db'));
  } catch { /* no lsof */ }
  fs.rmSync(tmp, { recursive: true, force: true });
  expect(leaked).toEqual([]);
});

async function repo(name: string): Promise<{ root: string; base: string }> {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function alpha(): number { return 1; }\n');
  fs.writeFileSync(path.join(root, 'src/b.ts'), "import { alpha } from './a';\nexport function beta(): number { return alpha(); }\n");
  const base = path.join(tmp, `${name}-cache`);
  await saveCachedIndex(await buildIndex(root, [], [], true), base);
  return { root, base };
}

async function editAndSave(root: string, base: string): Promise<void> {
  const full = (await loadCachedIndex(root, base, 'full'))!;
  fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function alpha(): number { return 1; }\nexport function gamma(): number { return 3; }\n');
  await patchIndex(full, new Set([path.join(root, 'src/a.ts')]), root);
  await saveCachedIndex(full, base);
}

describe('paused lazy index snapshots', () => {
  it('resume keeps the snapshot until a save or a head stamp commits', async () => {
    const { root, base } = await repo('pause');
    const ix = (await openLazyIndex(root, base, 'gs', { track: true }))!;
    expect(ix.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha']);
    pauseLazyIndex(ix);
    expect(resumeLazyIndex(ix)).toBe(true); // nothing committed in between
    pauseLazyIndex(ix);

    // paused = no read transaction: a writer can checkpoint the whole WAL
    const Db = await loadDb();
    const w = new Db(path.join(getCacheDir(root, base), 'index.db'));
    const [[busy]] = w.query('PRAGMA wal_checkpoint(TRUNCATE)');
    w.close();
    expect(busy).toBe(0);

    await editAndSave(root, base);
    expect(resumeLazyIndex(ix)).toBe(false);
    closeLazyIndex(ix);
    const fresh = (await openLazyIndex(root, base, 'gs', { track: true }))!;
    expect(fresh.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha', 'gamma']);
    pauseLazyIndex(fresh);

    await updateCachedGitHead(root, 'f'.repeat(40), base);
    expect(resumeLazyIndex(fresh)).toBe(false); // the stamp committed to index.db
    closeLazyIndex(fresh);
    const stamped = (await openLazyIndex(root, base, 'find'))!;
    expect(stamped.gitHead).toBe('f'.repeat(40));
    closeLazyIndex(stamped);
  });
});

describe('MCP cache reader', () => {
  it('shares one snapshot across calls, and the next call after a save sees it', async () => {
    const { root, base } = await repo('reader');
    const read = makeCacheReader(root, base, true);
    const a = await read();
    const [b, c] = await Promise.all([read(), read()]); // in flight together: same snapshot
    expect(b.index === a.index).toBe(true);
    expect(c.index === a.index).toBe(true);
    a.release?.(); b.release?.(); c.release?.();
    c.release?.(); // a second release of the same call is a no-op, not a double count

    const d = await read(); // nothing committed: the same (paused, now resumed) index, row caches intact
    expect(d.index === a.index).toBe(true);
    d.release?.();

    await editAndSave(root, base);
    const e = await read();
    expect(e.index === a.index).toBe(false); // (toBe on the closed index would read its getters)
    expect(e.index.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha', 'gamma']);
    e.release?.();
    closeLazyIndex(e.index); // paused is not closed: an open connection blocks the Windows cleanup of index.db
  });
});

describe('MCP cache reader, no cache and no keeper', () => {
  it('builds once, saves, and serves a lazy snapshot of the new index.db — never a resident index', async () => {
    const root = path.join(tmp, 'nokeeper');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function alpha(): number { return 1; }\n');
    const base = path.join(tmp, 'nokeeper-cache');
    const read = makeCacheReader(root, base, true);
    const ctx = await read(); // waits out the 3 s keeper grace, then builds in-process
    expect(fs.existsSync(path.join(getCacheDir(root, base), 'index.db'))).toBe(true);
    expect(typeof ctx.release).toBe('function'); // only a lazy snapshot has a release
    expect(ctx.index.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha']);
    ctx.release!();
    const again = await read(); // served from the db, no second build
    expect(again.index === ctx.index).toBe(true);
    again.release!();
    closeLazyIndex(again.index);
  }, 30_000);
});

// Found by an adversarial pass (2026-12-12): a call arriving while another is in flight used to share the in-flight
// snapshot WITHOUT a freshness check, so with overlapping calls a keeper save never reached new calls.
describe('MCP cache reader, overlapping calls', () => {
  it('a call that starts after a save sees it even while an older call is still running', async () => {
    const { root, base } = await repo('overlap');
    const read = makeCacheReader(root, base, true);
    const slow = await read(); // still in flight
    await editAndSave(root, base);
    expect(lazyIndexIsCurrent(slow.index)).toBe(false);
    const next = await read();
    expect(next.index === slow.index).toBe(false);
    expect(next.index.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha', 'gamma']);
    expect(slow.index.files.get('src/a.ts')!.symbols.map((s) => s.name)).toEqual(['alpha']); // its own snapshot, intact
    slow.release?.(); // the replaced snapshot closes with its last call…
    next.release?.(); // …the live one pauses
    const again = await read();
    expect(again.index === next.index).toBe(true); // nothing committed since: reused
    again.release?.();
    const Db = await loadDb();
    const w = new Db(path.join(getCacheDir(root, base), 'index.db'));
    // (a TRUNCATE checkpoint also moves data_version — measured — so the reader would reopen after it: safe direction)
    const [[busy]] = w.query('PRAGMA wal_checkpoint(TRUNCATE)');
    w.close();
    expect(busy).toBe(0); // no read transaction left behind
    closeLazyIndex(again.index); // the live snapshot is only paused, its connection still open (Windows cannot delete the db)
  });
});

describe('head stamp while index.db is write-locked', () => {
  it('fails without touching meta.json, so both files keep agreeing on the head', async () => {
    const { root, base } = await repo('stamp-locked');
    const dir = getCacheDir(root, base);
    const before = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).gitHead;
    const Db = await loadDb();
    const w = new Db(path.join(dir, 'index.db'));
    w.exec('BEGIN IMMEDIATE'); // another writer mid-save
    await expect(updateCachedGitHead(root, 'b'.repeat(40), base)).rejects.toThrow(/did not commit/); // after busy_timeout
    w.exec('ROLLBACK'); w.close();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).gitHead).toBe(before);
    const lazy = (await openLazyIndex(root, base, 'gs'))!;
    expect(lazy.gitHead).toBe(before);
    closeLazyIndex(lazy);
  }, 30_000);
});

// Windows cannot delete a file that any connection still has open (EBUSY on cache cleanup, and on a rebuild's swap of
// index.db). The data_version probe connection used to outlive its snapshots. lsof stands in for that check here.
const hasLsof = ((): boolean => { try { execFileSync('lsof', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
describe.skipIf(!hasLsof)('open connections to index.db', () => {
  const openCount = (dbFile: string): number => {
    try { return execFileSync('lsof', ['-p', String(process.pid), '-Fn'], { encoding: 'utf8' }).split('\n').filter((l) => l === `n${fs.realpathSync(dbFile)}`).length; }
    catch { return 0; }
  };
  it('a tracked snapshot and its probe are all closed after the last close', async () => {
    const { root, base } = await repo('no-open-handles');
    const dbFile = path.join(getCacheDir(root, base), 'index.db');
    const a = (await openLazyIndex(root, base, 'gs', { track: true }))!;
    const b = (await openLazyIndex(root, base, 'gs', { track: true }))!;
    expect(openCount(dbFile)).toBeGreaterThan(0);
    closeLazyIndex(a);
    expect(lazyIndexIsCurrent(b)).toBe(true); // the probe survives while another tracked snapshot is open
    closeLazyIndex(b);
    expect(openCount(dbFile)).toBe(0);
  });
});
