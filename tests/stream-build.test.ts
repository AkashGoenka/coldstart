// The keeper's streamed full build (streamBuildAndSave in src/index.ts: parse + spill → link on light data →
// streamed save) must write a cache that decodes to exactly what buildIndex + saveCachedIndex write, on every
// language family whose link steps read other files (Java packages, C++ header→definition, Rails/Laravel/C#
// synthetic edges, Python). Chunks of 3 files so each fixture spans several spilled chunks. File ORDER may differ
// (the streamed build keeps walk order; buildIndex keeps parse-completion order), so everything is compared sorted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { buildIndex, streamBuildAndSave } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, loadCachedIndexPaged, getCacheDir, setChunkSizeForTests } from '../src/cache/disk-cache.js';
import { loadIndexDb } from '../src/cache/index-db.js';
import type { CodebaseIndex } from '../src/types.js';

const FIXTURES = ['typescript', 'java', 'cpp', 'python', 'rails-mini', 'csharp-partials', 'laravel-mini'];
const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const canon = (ix: CodebaseIndex | null): Record<string, string[]> => {
  if (!ix) throw new Error('cache did not load');
  const sorted = (xs: Iterable<unknown>): string[] => [...xs].map((x) => JSON.stringify(x)).sort();
  const adj = (m: Map<string, string[]>): string[] => [...m].map(([k, v]) => `${k}>${[...v].sort().join(',')}`).sort();
  return {
    files: [...ix.files.values()].map((f) => JSON.stringify(f)).sort(),
    edges: sorted(ix.edges),
    symbolEdges: sorted(ix.symbolEdges),
    outEdges: adj(ix.outEdges),
    inEdges: adj(ix.inEdges),
    postings: [...ix.contentTokenPostings].map(([t, l]) => `${t}>${[...l].sort().join(',')}`).sort(),
  };
};

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-stream-')); setChunkSizeForTests(3); });
afterAll(() => { setChunkSizeForTests(512); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('streamed build = buildIndex + saveCachedIndex', () => {
  for (const fx of FIXTURES) {
    it(fx, async () => {
      const root = path.join(tmp, fx);
      fs.cpSync(path.join(fixturesDir, fx), root, { recursive: true });
      // Pad small fixtures with copies of their own sources so they span several 3-file chunks.
      for (let pad = 1; fs.readdirSync(root, { recursive: true }).length < 12 && pad <= 4; pad++) {
        for (const e of fs.readdirSync(path.join(fixturesDir, fx))) {
          if (e.startsWith('.') || /\.(json|lock|toml|xml|gradle)$/.test(e)) continue;
          fs.cpSync(path.join(fixturesDir, fx, e), path.join(root, `pad${pad}`, e), { recursive: true });
        }
      }
      const fullBase = path.join(tmp, `${fx}-full`), streamBase = path.join(tmp, `${fx}-stream`);
      await saveCachedIndex(await buildIndex(root, [], [], true), fullBase);
      await streamBuildAndSave(root, [], [], true, streamBase);

      const want = canon(await loadCachedIndex(root, fullBase, 'full'));
      expect(want.files.length).toBeGreaterThan(3); // several 3-file chunks
      expect(canon(await loadCachedIndex(root, streamBase, 'full'))).toEqual(want);
      // the streamed save writes index.db chunk by chunk: same decode as the in-memory build's db and its gz cache
      expect(canon((await loadIndexDb(getCacheDir(root, streamBase)))!)).toEqual(want);
      expect(canon((await loadIndexDb(getCacheDir(root, fullBase)))!)).toEqual(want);
      // The keeper's paged load of a streamed cache works too.
      expect(canon(await loadCachedIndexPaged(root, streamBase))).toEqual(canon(await loadCachedIndexPaged(root, fullBase)));
      // No spill left behind.
      expect(fs.readdirSync(getCacheDir(root, streamBase)).filter((f) => f.startsWith('spill-'))).toEqual([]);
    });
  }
});
