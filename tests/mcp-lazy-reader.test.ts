// The MCP reader serves every tool call from ONE lazy index.db snapshot, paused between calls (no read transaction, so
// the keeper's checkpoints proceed) and reused only while nothing was committed since — a keeper save or a head stamp
// must reach the very next call. Also: a head stamp lands in index.db too (lazy CLI readers read the head from it).
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildIndex, makeCacheReader } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, getCacheDir, openLazyIndex, updateCachedGitHead } from '../src/cache/disk-cache.js';
import { pauseLazyIndex, resumeLazyIndex, closeLazyIndex, loadDb } from '../src/cache/index-db.js';
import { patchIndex } from '../src/indexer/patch.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-mcp-lazy-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
    const ix = (await openLazyIndex(root, base, 'gs'))!;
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
    const fresh = (await openLazyIndex(root, base, 'gs'))!;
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
  });
});
