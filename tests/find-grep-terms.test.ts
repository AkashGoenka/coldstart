import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { buildIndex } from '../src/index.js';
import { saveCachedIndex, getCacheDir } from '../src/cache/disk-cache.js';
import { parseTerms } from '../src/server/find.js';
import { nativeRank } from '../src/server/native-rank.js';
// @ts-expect-error — plain .mjs hook, no types
import { canonicalFindKey } from '../hooks/canonical-find-key.mjs';

/**
 * An agent's grep pattern used as a find query keeps its identifiers: regex escapes (`\|` `\b` `\.`) and regex
 * syntax (`^ $ ? * + { }`) separate terms instead of gluing them into a token the identifier check drops.
 * Patterns are real greps from coldstart sessions. find parses terms twice (TS parseTerms, Rust parse_terms in
 * crates/find) and the PreToolUse dedup key parses them a third time; all three must agree.
 */
const CASES: [string, string[]][] = [
  ['gzip|gunzip|json\\.gz|spill', ['gzip', 'gunzip', 'json', 'spill']],
  ['encodeSymRef\\|symIdx\\|const refOf', ['encodeSymRef', 'symIdx', 'const', 'refOf']],
  ['^const SCHEMA\\b', ['const', 'SCHEMA']],
  ['\\bstampIndexDbHead\\b', ['stampIndexDbHead']],
  ['^export (async )?function', ['export', 'async', 'function']],
  ['opt.?in|COLDSTART_EMBEDDER|filesEnabled', ['opt', 'COLDSTART_EMBEDDER', 'filesEnabled']],
  ['private async rebuild()\\|rebuild(): Promise', ['private', 'async', 'rebuild', 'Promise']],
  ['\\w+Store\\s*=\\s*\\{', ['Store']],
  ['handle[A-Z]\\w+Click{1,3}$', ['handle', 'Click']],
  ['[[:space:]]*grep[Ss]chema', ['grep', 'chema']],
  ['\\[multi-file\\]', ['multi-file']],
  ['plain identifiers stay', ['plain', 'identifiers', 'stay']],
];

describe('find terms from grep patterns', () => {
  let tmp: string;
  beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coldstart-grep-terms-')); });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('parseTerms keeps the identifiers of a grep pattern', () => {
    for (const [q, want] of CASES) expect(parseTerms(q), q).toEqual(want);
  });

  it('Rust parse_terms agrees with parseTerms on every pattern', async () => {
    const root = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'export const refOf = 1; // gzip spill SCHEMA\n');
    execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
    const base = path.join(tmp, 'cache');
    await saveCachedIndex(await buildIndex(root, [], [], true), base);
    const cacheDir = getCacheDir(root, base);
    for (const [q] of CASES) expect((await nativeRank(root, cacheDir, q)).terms, q).toEqual(parseTerms(q));
  });

  it('the dedup key treats `a\\|b` and `a|b` as the same find', () => {
    expect(canonicalFindKey("coldstart find 'encodeSymRef\\|symIdx'")).toBe(canonicalFindKey("coldstart find 'encodeSymRef|symIdx'"));
    expect(canonicalFindKey("coldstart find '\\bSCHEMA\\b'")).toBe(canonicalFindKey('coldstart find SCHEMA'));
  });
});
