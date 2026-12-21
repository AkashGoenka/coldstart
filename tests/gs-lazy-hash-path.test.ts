// gs over the lazy index.db reader when an indexed path contains '#'. Symbol ids are `path#name`, and the save resolves
// an id by splitting at its FIRST '#', so with such a path the "edges into file F = rows with slot F" shortcut is not
// exact: lazyCallEdges must decline (null) and gs falls back to scanning symbolEdges — pages equal the fully decoded index's.
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { buildIndex } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, getCacheDir } from '../src/cache/disk-cache.js';
import { openIndexDbLazy, lazyCallEdges, closeLazyIndex } from '../src/cache/index-db.js';
import { handleGetStructure } from '../src/server/tools.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gs-hash-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('gs on a lazy index with a "#" in a path', () => {
  it('falls back to the symbolEdges scan and renders the same pages', async () => {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/a#b.ts'), 'export function hashy(): number { return 1; }\n');
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'export function plain(): number { return 2; }\n');
    fs.writeFileSync(path.join(root, 'src/use.ts'),
      "import { hashy } from './a#b';\nimport { plain } from './a';\nexport function both(): number { return hashy() + plain(); }\n");
    const base = path.join(tmp, 'cache');
    await saveCachedIndex(await buildIndex(root, [], [], true), base);

    const full = (await loadCachedIndex(root, base, 'full'))!;
    const lazy = (await openIndexDbLazy(getCacheDir(root, base), 'gs'))!.index;
    expect(lazyCallEdges(lazy)).toBeNull();
    for (const id of full.files.keys()) {
      for (const args of [{ file_path: id }, { file_path: id, view: 'callers' as const }, { file_path: id, symbol: full.files.get(id)!.symbols[0]?.name ?? 'x' }]) {
        expect(JSON.stringify(handleGetStructure(lazy, args, null)), `${id} ${JSON.stringify(args)}`)
          .toBe(JSON.stringify(handleGetStructure(full, args, null)));
      }
    }
    // the page that matters: a.ts's caller list must not pick up calls to a#b.ts's symbols, and vice versa
    const callers = (handleGetStructure(lazy, { file_path: 'src/a#b.ts', view: 'callers' }, null) as { __rawText?: string }).__rawText ?? '';
    expect(callers).toContain('hashy');
    closeLazyIndex(lazy);
  });
});
