// Render find + gs pages from ONE dist over a repo's existing cache, for a byte-identity check between two builds.
//
//   node scripts/page-identity.mjs <dist> <repoRoot> <cacheBase> <queries.json> <out.json>
//
// queries.json is created on the first run (derived from the index, deterministic) and reused afterwards, so an old
// and a new dist render the SAME queries. Compare with:  cmp old.json new.json  (or: node scripts/page-identity.mjs
// --diff old.json new.json, which names the first differing pages). Pages are rendered the way src/cli.ts runFind /
// runGs do: buildRichPage (text + json) and handleGetStructure with the co-change sidecar, embedder off.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

if (process.argv[2] === '--diff') {
  const [a, b] = process.argv.slice(3).map((p) => JSON.parse(readFileSync(p, 'utf8')));
  let bad = 0;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[k] === b[k]) continue;
    if (++bad <= 10) {
      const x = a[k] ?? '', y = b[k] ?? '';
      let i = 0; while (i < x.length && x[i] === y[i]) i++;
      console.log(`DIFF ${k} @${i}\n  old: ${JSON.stringify(x.slice(Math.max(0, i - 60), i + 120))}\n  new: ${JSON.stringify(y.slice(Math.max(0, i - 60), i + 120))}`);
    }
  }
  console.log(bad ? `${bad} of ${Object.keys(a).length} pages differ` : `IDENTICAL: ${Object.keys(a).length} pages`);
  process.exit(bad ? 1 : 0);
}

const [distArg, rootArg, baseArg, qPath, outPath] = process.argv.slice(2);
if (!outPath) { console.error('usage: page-identity.mjs <dist> <repoRoot> <cacheBase> <queries.json> <out.json>'); process.exit(1); }
process.env.COLDSTART_EMBEDDER = '0';
const dist = resolve(distArg), root = resolve(rootArg), base = resolve(baseArg);
await import(resolve(dist, '../hooks/regex-engine.mjs'));
const { loadCachedIndex } = await import(dist + '/cache/disk-cache.js');
const { buildRichPage } = await import(dist + '/server/find.js');
const { handleGetStructure } = await import(dist + '/server/tools.js');
const { loadCoChange } = await import(dist + '/indexer/cochange.js');

let queries;
if (existsSync(qPath)) queries = JSON.parse(readFileSync(qPath, 'utf8'));
else {
  // Deterministic: every k-th file by path (non-test, has symbols) + the 5 most-imported files.
  const ix = await loadCachedIndex(root, base, 'gs');
  if (!ix) throw new Error('no cache at ' + base);
  // index keys are the repo-relative ids gs resolves (f.path is absolute)
  const files = [...ix.files].filter(([, f]) => !f.isTestFile && f.symbols.length > 0).map(([id, f]) => ({ id, f }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const step = Math.max(1, Math.floor(files.length / 25));
  const picked = files.filter((_, i) => i % step === 0).slice(0, 25);
  const hubs = [...files].sort((a, b) => b.f.importedByCount - a.f.importedByCount || (a.id < b.id ? -1 : 1)).slice(0, 5);
  const gs = [...new Set([...picked, ...hubs].map((x) => x.id))];
  const find = picked.map(({ f }) => [...new Set(f.symbols.map((s) => s.name).filter((n) => n.length >= 4))].slice(0, 3).join(' ')).filter(Boolean);
  const sym = picked.slice(0, 8).map(({ id, f }) => ({ file: id, symbol: f.symbols[0].name }));
  queries = { find, gs, sym };
  writeFileSync(qPath, JSON.stringify(queries, null, 2));
}

const out = {};
const t0 = performance.now();
const fx = await loadCachedIndex(root, base, 'find');
for (const q of queries.find) {
  out[`find:${q}`] = await buildRichPage(fx, root, q, false, false, {});
  out[`find-json:${q}`] = await buildRichPage(fx, root, q, true, false, {});
}
const gx = await loadCachedIndex(root, base, 'gs');
const co = loadCoChange(root, base);
const page = (args) => { const r = handleGetStructure(gx, args, co); return r.__rawText ?? JSON.stringify(r); };
for (const f of queries.gs) {
  out[`gs:${f}`] = page({ file_path: f });
  for (const view of ['symbols', 'imports', 'importers', 'callers']) out[`gs-${view}:${f}`] = page({ file_path: f, view });
}
for (const { file, symbol } of queries.sym) {
  out[`gs-symbol:${file}#${symbol}`] = page({ file_path: file, symbol });
  out[`gs-match:${file}#${symbol}`] = page({ file_path: file, match: symbol });
  // derived from the same queries (no queries.json change): regex / OR match, a match no symbol has, a path suffix
  out[`gs-regex:${file}#${symbol}`] = page({ file_path: file, match: `/^${symbol.slice(0, 3)}/` });
  out[`gs-or:${file}#${symbol}`] = page({ file_path: file, match: `${symbol}|${file.split('/').pop().split('.')[0]}`, view: 'importers' });
  out[`gs-miss:${file}#${symbol}`] = page({ file_path: file, match: 'zqxj_nothing_here' });
  out[`gs-suffix:${file}`] = page({ file_path: file.split('/').slice(-2).join('/') });
}
out['gs-notfound'] = page({ file_path: 'no/such/file_zqxj.ts' });
writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`${Object.keys(out).length} pages in ${Math.round(performance.now() - t0)} ms → ${outPath}`);
process.exit(0);
