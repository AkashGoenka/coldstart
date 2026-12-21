// The keeper's paged index (src/cache/light.ts, B2): the same edits applied to a FULL index (every reader, every
// in-process build) and to a PAGED one (the keeper) must leave caches that decode identically — files, edges,
// symbol edges, postings membership, fingerprints — on every language family whose patch steps read other files
// (Java packages, C++ header→definition, Rails/Laravel/C# synthetic edges, Python). Chunks of 3 files so a dozen-
// file fixture spans several chunks: reuse, paging, empty slots and appends all happen.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../src/index.js';
import {
  saveCachedIndex, loadCachedIndex, loadCachedIndexPaged, getCacheDir, setChunkSizeForTests,
} from '../src/cache/disk-cache.js';
import { isLight, LightAccessError } from '../src/cache/light.js';
import { loadDb, loadIndexDb, openIndexDbLazy, importEdgesFrom, closeLazyIndex, lazyCallEdges } from '../src/cache/index-db.js';
import { handleGetStructure } from '../src/server/tools.js';
import type { SymbolEdge, IndexedFile } from '../src/types.js';
import { encodeFile, decodeFile } from '../src/cache/codec.js';
import { patchIndex } from '../src/indexer/patch.js';
import { lintIndexInvariants } from '../src/indexer/invariants.js';
import { nativeRank } from '../src/server/native-rank.js';
import type { CodebaseIndex } from '../src/types.js';

const FIXTURES = ['typescript', 'java', 'cpp', 'python', 'rails-mini', 'csharp-partials', 'laravel-mini'];
// fileURLToPath, not URL.pathname: on Windows .pathname is '/D:/a/…' and path.join makes it 'D:\\D:\\a\\…'.
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const dump = (ix: CodebaseIndex | null): string => {
  if (!ix) throw new Error('cache did not load');
  return JSON.stringify(
    { ...ix, indexedAt: 0, contentTokenPostings: [...ix.contentTokenPostings].sort((a, b) => (a[0] < b[0] ? -1 : 1)) },
    (_k, v) => (v instanceof Map ? [...v] : v),
  );
};
/** The file table as index.db stores it: path by slot, '' for a deleted slot. */
const table = async (root: string, base: string): Promise<string[]> => {
  const Db = await loadDb();
  const db = new Db(path.join(getCacheDir(root, base), 'index.db'), true);
  try {
    const slots = JSON.parse(db.query("SELECT v FROM meta WHERE k = 'slots'")[0][0] as string) as number;
    const out: string[] = new Array<string>(slots).fill('');
    for (const [slot, p] of db.query('SELECT slot, path FROM files')) out[slot as number] = p as string;
    return out;
  } finally { db.close(); }
};

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-paged-')); setChunkSizeForTests(3); });
afterAll(() => { setChunkSizeForTests(512); fs.rmSync(tmp, { recursive: true, force: true }); });

/** What a 'gs'-profile read of an index holds: every file as its core tuple only (no build fields, no fingerprints),
 *  in the key order a loader produces — the reference the lazy index over index.db must equal. */
function slimGs(full: CodebaseIndex): CodebaseIndex {
  const files = new Map<string, IndexedFile>();
  for (const [id, f] of full.files) files.set(id, decodeFile(id, full.rootDir, encodeFile(f)[0], undefined, undefined));
  return {
    rootDir: full.rootDir, indexedAt: full.indexedAt, gitHead: full.gitHead, files, edges: full.edges,
    outEdges: full.outEdges, inEdges: full.inEdges, contentTokenPostings: full.contentTokenPostings,
    symbolEdges: full.symbolEdges, profile: 'gs',
  } as CodebaseIndex;
}

describe('paged keeper index = full index, after every edit', () => {
  for (const fx of FIXTURES) {
    it(fx, async () => {
      const root = path.join(tmp, fx);
      fs.cpSync(path.join(fixturesDir, fx), root, { recursive: true });
      // Small fixtures: add copies of their own top-level source dirs/files until there are enough files for five
      // distinct roles across several 3-file chunks.
      for (let pad = 1; fs.readdirSync(root, { recursive: true }).length < 12 && pad <= 4; pad++) {
        for (const e of fs.readdirSync(path.join(fixturesDir, fx))) {
          if (e.startsWith('.') || /\.(json|lock|toml|xml|gradle)$/.test(e)) continue;
          fs.cpSync(path.join(fixturesDir, fx, e), path.join(root, `pad${pad}`, e), { recursive: true });
        }
      }
      const fullBase = path.join(tmp, `${fx}-full`), pagedBase = path.join(tmp, `${fx}-paged`);
      const built = await buildIndex(root, [], [], true);
      await saveCachedIndex(built, fullBase);
      fs.cpSync(fullBase, pagedBase, { recursive: true });
      const F = (await loadCachedIndex(root, fullBase, 'full'))!;
      const P = (await loadCachedIndexPaged(root, pagedBase))!;
      expect(P).not.toBeNull();

      // Every file starts light; a heavy field throws instead of reading as empty.
      const anyFile = [...P.files.values()][0];
      expect(isLight(anyFile)).toBe(true);
      expect(() => anyFile.imports).toThrow(LightAccessError);

      const ids = [...F.files.keys()].filter((id) => !id.startsWith('.'));
      expect(ids.length).toBeGreaterThanOrEqual(6);
      const abs = (id: string): string => path.join(root, id);
      const ext = (id: string): string => path.extname(id);
      const [edit, del, addFrom, ren, readd] = [ids[0], ids[1], ids[2], ids[3], ids[ids.length - 1]];
      const newId = path.join(path.dirname(addFrom), `paged_new${ext(addFrom)}`);
      const renId = ren.slice(0, -ext(ren).length) + `_renamed${ext(ren)}`;
      const readdBody = fs.readFileSync(abs(readd));

      type Step = { name: string; run: () => void; changed: string[]; save: boolean };
      const steps: Step[] = [
        { name: 'edit', run: () => { const b = fs.readFileSync(abs(edit), 'utf8'); fs.writeFileSync(abs(edit), b.slice(0, Math.ceil(b.length / 2))); }, changed: [edit], save: true },
        { name: 'delete', run: () => fs.rmSync(abs(del)), changed: [del], save: true },
        { name: 'add + rename', run: () => { fs.copyFileSync(abs(addFrom), abs(newId)); fs.renameSync(abs(ren), abs(renId)); }, changed: [newId, ren, renId], save: true },
        { name: 'delete, no save', run: () => fs.rmSync(abs(readd)), changed: [readd], save: false },
        { name: 're-add', run: () => fs.writeFileSync(abs(readd), readdBody), changed: [readd], save: true },
      ];
      for (const st of steps) {
        st.run();
        const changed = new Set(st.changed.map(abs));
        await patchIndex(F, changed, root);
        await patchIndex(P, changed, root);
        expect(lintIndexInvariants(P), `${fx} ${st.name}: lint`).toEqual([]);
        if (!st.save) continue;
        await saveCachedIndex(F, fullBase);
        await saveCachedIndex(P, pagedBase);
        const fromPaged = await loadCachedIndex(root, pagedBase, 'full');
        expect(dump(fromPaged), `${fx} ${st.name}`).toBe(dump(await loadCachedIndex(root, fullBase, 'full')));
        // a paged save and a full save of the same edits write a db that decodes to the same index, and the paged load agrees
        expect(dump(await loadIndexDb(getCacheDir(root, pagedBase))), `${fx} ${st.name}: paged index.db`).toBe(dump(fromPaged));
        expect(dump(await loadIndexDb(getCacheDir(root, fullBase))), `${fx} ${st.name}: full index.db`)
          .toBe(dump(await loadCachedIndex(root, fullBase, 'full')));
        // find's lazy index over index.db = the 'gs' view of the full decode minus symbol edges, read key by key AND by iteration
        const gz = slimGs((await loadCachedIndex(root, pagedBase, 'full'))!);
        const lazy = (await openIndexDbLazy(getCacheDir(root, pagedBase), 'find'))!.index;
        for (const id of gz.files.keys()) {
          expect(JSON.stringify(lazy.files.get(id)), `${fx} ${st.name}: lazy get ${id}`).toBe(JSON.stringify(gz.files.get(id)));
          expect(lazy.outEdges.get(id)).toEqual(gz.outEdges.get(id));
          expect(lazy.inEdges.get(id)).toEqual(gz.inEdges.get(id));
          expect(importEdgesFrom(lazy, id)).toEqual(gz.edges.filter((e) => e.from === id));
        }
        for (const [tok, list] of gz.contentTokenPostings) expect(lazy.contentTokenPostings.get(tok)).toEqual(list);
        const asGs = {
          rootDir: lazy.rootDir, indexedAt: lazy.indexedAt, gitHead: lazy.gitHead, files: lazy.files, edges: lazy.edges,
          outEdges: lazy.outEdges, inEdges: lazy.inEdges, contentTokenPostings: lazy.contentTokenPostings,
          symbolEdges: gz.symbolEdges, profile: 'gs',
        } as CodebaseIndex; // gz key order, so the JSON dumps compare
        expect(dump(asGs), `${fx} ${st.name}: lazy dump`).toBe(dump(gz));
        closeLazyIndex(lazy);
        // gs's lazy index: call edges read by slot = the symbolEdges scan, and every gs page = the gz index's page
        const lgs = (await openIndexDbLazy(getCacheDir(root, pagedBase), 'gs'))!.index;
        const calls = lazyCallEdges(lgs)!;
        expect(calls, `${fx}: no '#' path, so the slot reads apply`).not.toBeNull();
        const co = null;
        for (const id of gz.files.keys()) {
          const own = new Set(gz.files.get(id)!.symbols.map((s) => s.id));
          const isCall = (e: SymbolEdge): boolean => e.type === 'calls';
          expect(calls.into(id), `${fx} ${st.name}: calls into ${id}`).toEqual(gz.symbolEdges.filter((e) => isCall(e) && own.has(e.to)));
          expect(calls.from(id), `${fx} ${st.name}: calls from ${id}`).toEqual(gz.symbolEdges.filter((e) => isCall(e) && own.has(e.from)));
          const sym = gz.files.get(id)!.symbols[0]?.name;
          for (const args of [
            { file_path: id }, { file_path: id, view: 'callers' as const }, { file_path: id, view: 'imports' as const },
            { file_path: id, view: 'importers' as const, match: sym ?? 'x' }, ...(sym ? [{ file_path: id, symbol: sym }] : []),
          ]) {
            expect(JSON.stringify(handleGetStructure(lgs, args, co)), `${fx} ${st.name}: gs ${JSON.stringify(args)}`)
              .toBe(JSON.stringify(handleGetStructure(gz, args, co)));
          }
        }
        closeLazyIndex(lgs);
        for (const f of P.files.values()) expect(isLight(f), `${fx} ${st.name}: ${f.id} light after save`).toBe(true);
      }

      // The delete left an empty slot (no renumbering) and the re-added file was appended, not put back.
      const slots = await table(root, pagedBase);
      expect(slots).toContain('');
      expect(slots.indexOf(readd)).toBe(slots.length - 1);

      // find's Rust ranker ignores empty slots: same ranking as a compact save of the same index.
      const compactBase = path.join(tmp, `${fx}-compact`);
      await saveCachedIndex((await loadCachedIndex(root, pagedBase, 'full'))!, compactBase);
      const sym = [...F.files.values()].flatMap((f) => f.symbols.map((s) => s.name))[0] ?? 'index';
      const q = `${sym} ${path.basename(path.dirname(edit)) || 'src'} paged`;
      const norm = (r: Awaited<ReturnType<typeof nativeRank>>) =>
        ('ranked' in r ? r.ranked.map(([p, t]) => `${p}:${[...t].sort().join(',')}`) : [r.empty]);
      expect(norm(await nativeRank(root, getCacheDir(root, pagedBase), q)))
        .toEqual(norm(await nativeRank(root, getCacheDir(root, compactBase), q)));
    }, 60_000);
  }
});
