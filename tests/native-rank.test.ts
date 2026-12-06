import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, getCacheDir } from '../src/cache/disk-cache.js';
import { rankFiles } from '../src/server/find.js';
import { nativeRank } from '../src/server/native-rank.js';
import type { CodebaseIndex } from '../src/types.js';

/**
 * The Rust ranker (crates/find) must rank EXACTLY like the TypeScript rankFiles it replaces: the same terms, the same
 * files in the same order, each covering the same terms. Runs on a fixture carrying every case where a cheaper scan
 * breaks (UTF-16 BOMs, JS-lowercase folds ſ/K/İ, nested terms, ignored/hidden/binary files, path- and name-only hits,
 * score ties broken by collation) and on this repo with the 70 v-find1 queries. Embedder off (vitest.config), so the
 * TypeScript side has no re-rank either.
 */
type Row = { terms: string[]; empty?: string; ranked?: [string, string[]][] };
const fromTs = (r: Awaited<ReturnType<typeof rankFiles>>): Row => 'empty' in r
  ? { terms: r.terms, empty: r.empty }
  : { terms: r.terms, ranked: r.ranked.map(([p, s]) => [p, [...s].sort()]) };
const fromRs = (r: Awaited<ReturnType<typeof nativeRank>>): Row => 'empty' in r
  ? { terms: r.terms, empty: r.empty }
  : { terms: r.terms, ranked: r.ranked.map(([p, s]) => [p, [...s].sort()]) };

async function indexed(root: string, base: string): Promise<{ index: CodebaseIndex; cacheDir: string }> {
  await saveCachedIndex(await buildIndex(root, [], [], true), base);
  const index = await loadCachedIndex(root, base, 'find');
  if (!index) throw new Error('cache did not load');
  return { index, cacheDir: getCacheDir(root, base) };
}

async function expectSame(index: CodebaseIndex, root: string, cacheDir: string, queries: string[]) {
  for (const q of queries) {
    const ts = fromTs(await rankFiles(index, root, q));
    const rs = fromRs(await nativeRank(root, cacheDir, q));
    expect(rs, `query: ${q}`).toEqual(ts);
  }
}

const utf16be = (s: string): Buffer => Buffer.from(Buffer.from('﻿' + s, 'utf16le')).swap16();

describe('native rank = TypeScript rankFiles', () => {
  let tmp: string;
  beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-native-rank-')); });
  afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('fixture: encodings, case folds, ignores, ties', async () => {
    const root = path.join(tmp, 'fixture');
    const files: Record<string, string | Buffer> = {
      '.gitignore': 'ignored/\n',
      'src/overlap.ts': 'export const a = panelogix;\n',
      'src/nested.ts': 'export class Reporters {}\nexport const e = ExpressionReporter;\n',
      'src/longs.ts': 'export const s = "ſtate frobnicate";\n',
      'src/kelvin.ts': 'export const k = "Kelvin frobnicate";\n',
      'src/dotted-i.ts': 'export const d = "İstanbul quokkafy";\n',
      'src/crlf.ts': 'export const c = 1;\r\nfrobnicate();\r\n',
      'src/utf16le.ts': Buffer.from('﻿export const u = "zebracorn frobnicate";\n', 'utf16le'),
      'src/utf16be.ts': utf16be('export const b = "quokkafy";\n'),
      'src/utf8bom.ts': '﻿export const m = "quokkafy zebracorn";\n',
      'src/zebracorn/index.ts': 'export function makeZebracorn() { return 1; }\n',
      'src/frob_nicate.ts': 'export function frobNicate() { return 2; }\n',
      'src/tie-a.ts': 'export const t = "tiebreak";\n',
      'src/Tie-b.ts': 'export const t = "tiebreak";\n',
      'src/tie_c.ts': 'export const t = "tiebreak";\n',
      'src/bin.ts': Buffer.concat([Buffer.from('export const z = "frobnicate";\n'), Buffer.from([0, 1, 2, 0])]),
      'ignored/skip.ts': 'export const i = "frobnicate quokkafy";\n',
      '.hidden/skip.ts': 'export const h = "frobnicate";\n',
      'tests/frob.test.ts': 'frobnicate("x");\n',
    };
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
    const { index, cacheDir } = await indexed(root, path.join(tmp, 'cache-fixture'));
    await expectSame(index, root, cacheDir, [
      'frobnicate', 'zebracorn quokkafy', 'panelogix logix', 'Reporter Reporters ExpressionReporter', 'state kelvin',
      'istanbul quokkafy', 'frob-nicate frob_nicate', 'tiebreak', 'tiebreak frobnicate zebracorn', 'nothinghere',
      'ab', '... 12 []', 'makeZebracorn frobNicate quokkafy panelogix',
    ]);
  }, 60_000);

  it('this repo: 70 v-find1 queries', async () => {
    const root = path.resolve(__dirname, '..');
    const { index, cacheDir } = await indexed(root, path.join(tmp, 'cache-repo'));
    const qs = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/native-rank-coldstart-queries.json'), 'utf8')) as { query: string }[];
    await expectSame(index, root, cacheDir, qs.map((q) => q.query));
  }, 120_000);

  it('a cache version mismatch is an error, not a misread', async () => {
    const root = path.join(tmp, 'fixture');
    const cacheDir = getCacheDir(root, path.join(tmp, 'cache-fixture'));
    const metaPath = path.join(cacheDir, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    fs.writeFileSync(metaPath, JSON.stringify({ ...meta, version: '0.0.0' }));
    try {
      await expect(nativeRank(root, cacheDir, 'frobnicate')).rejects.toThrow(/cache version/);
    } finally {
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    }
  });
});
