import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex } from '../src/index.js';
import { saveCachedIndex, loadCachedIndex, getCacheDir } from '../src/cache/disk-cache.js';
import { rankFiles } from '../src/server/find.js';
import { nativeRank, prestartRank } from '../src/server/native-rank.js';
import { loadDb, INDEX_DB, closeLazyIndex } from '../src/cache/index-db.js';
import type { CodebaseIndex } from '../src/types.js';

/**
 * find's ranking runs in Rust (crates/find). Until step 2 of the Rust ranker plan it was checked query by query
 * against the TypeScript rankFiles it replaced (identical on 3 OSes, PR #213); that ranker is gone, so its answers on
 * the fixture below are frozen in tests/fixtures/native-rank-fixture-golden.json. The fixture carries every case
 * where a cheaper scan breaks (UTF-16 BOMs, JS-lowercase folds ſ/K/İ, nested terms, ignored/hidden/binary files,
 * path- and name-only hits, score ties broken by collation). A deliberate ranking change regenerates it:
 * UPDATE_GOLDEN=1 npx vitest run tests/native-rank.test.ts. Embedder off (vitest.config), so no re-rank.
 */
type Row = { terms: string[]; empty?: string; ranked?: [string, string[]][] };
const row = (r: Awaited<ReturnType<typeof rankFiles>>): Row => 'empty' in r
  ? { terms: r.terms, empty: r.empty }
  : { terms: r.terms, ranked: r.ranked.map(([p, s]) => [p, [...s].sort()]) };
const GOLDEN = path.join(__dirname, 'fixtures/native-rank-fixture-golden.json');

// find loads are lazy: each holds an open index.db handle, which Windows will not let the cleanup delete
const lazyOpened: CodebaseIndex[] = [];

async function indexed(root: string, base: string): Promise<{ index: CodebaseIndex; cacheDir: string }> {
  await saveCachedIndex(await buildIndex(root, [], [], true), base);
  const index = await loadCachedIndex(root, base, 'find');
  if (!index) throw new Error('cache did not load');
  lazyOpened.push(index);
  return { index, cacheDir: getCacheDir(root, base) };
}

const utf16be = (s: string): Buffer => Buffer.from(Buffer.from('﻿' + s, 'utf16le')).swap16();

describe('find ranking (Rust)', () => {
  let tmp: string;
  beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-native-rank-')); });
  afterAll(() => { for (const ix of lazyOpened) closeLazyIndex(ix); fs.rmSync(tmp, { recursive: true, force: true }); });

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
    void cacheDir;
    const queries = [
      'frobnicate', 'zebracorn quokkafy', 'panelogix logix', 'Reporter Reporters ExpressionReporter', 'state kelvin',
      'istanbul quokkafy', 'frob-nicate frob_nicate', 'tiebreak', 'tiebreak frobnicate zebracorn', 'nothinghere',
      'ab', '... 12 []', 'makeZebracorn frobNicate quokkafy panelogix',
    ];
    const got: Record<string, Row> = {};
    for (const q of queries) got[q] = row(await rankFiles(index, root, q));
    if (process.env['UPDATE_GOLDEN'] === '1') fs.writeFileSync(GOLDEN, JSON.stringify(got, null, 1) + '\n');
    expect(got).toEqual(JSON.parse(fs.readFileSync(GOLDEN, 'utf8')));
  }, 60_000);

  it('a keeper save between the index load and the ranking never yields a path the loaded index lacks', async () => {
    const root = path.join(tmp, 'race');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'export const a = "wombatize";\n');
    const base = path.join(tmp, 'cache-race');
    const { index: oldIndex, cacheDir } = await indexed(root, base);
    // the keeper saves a newer generation (one more matching file) after the reader loaded the old one
    fs.writeFileSync(path.join(root, 'src/b.ts'), 'export const b = "wombatize";\n');
    await saveCachedIndex(await buildIndex(root, [], [], true), base);
    const fresh = await rankFiles(oldIndex, root, 'wombatize');
    expect(row(fresh).ranked?.map(([p]) => p)).toEqual(['src/a.ts']); // never a path the loaded index lacks
    const newIndex = (await loadCachedIndex(root, base, 'find'))!;
    lazyOpened.push(newIndex);
    // a ranking started before the load (prestartRank) is used when its generation matches
    prestartRank(root, cacheDir, 'wombatize');
    expect(row(await rankFiles(newIndex, root, 'wombatize')).ranked?.map(([p]) => p)).toEqual(['src/a.ts', 'src/b.ts']);
  }, 60_000);

  it('an index with no on-disk cache is an error, not a silent empty page', async () => {
    const root = path.join(tmp, 'race');
    await expect(rankFiles(await buildIndex(root, [], [], true), root, 'wombatize')).rejects.toThrow(/no on-disk cache/);
  }, 60_000);

  it('a cache version mismatch is an error, not a misread', async () => {
    const root = path.join(tmp, 'fixture');
    const cacheDir = getCacheDir(root, path.join(tmp, 'cache-fixture'));
    // the ranker reads index.db (src/cache/index-db.ts): fake an old format in its meta table
    const Db = await loadDb();
    const db = new Db(path.join(cacheDir, INDEX_DB));
    const [[orig]] = db.query("SELECT v FROM meta WHERE k = 'version'");
    db.exec(`UPDATE meta SET v = '"0.0.0"' WHERE k = 'version'`);
    try {
      await expect(nativeRank(root, cacheDir, 'frobnicate')).rejects.toThrow(/cache version/);
    } finally {
      db.query('UPDATE meta SET v = ? WHERE k = \'version\'', [orig]);
      db.close();
    }
  });
});
