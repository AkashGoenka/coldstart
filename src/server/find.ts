/**
 * `coldstart find <terms...>` — the rich-page query surface.
 *
 * One command, one page, one read. The design (verified against the arches
 * q03/q09 traces, see docs/) fuses two signals the two-tool surface kept apart:
 *
 *   - grep-RECALL for candidate selection: ripgrep every term across the repo,
 *     rank files by DISTINCT-TERM COVERAGE. This catches body-level matches the
 *     declared-name index misses (nested defs, dynamic refs) and is the reason a
 *     discriminating file rises — it covers MORE of the query than its lookalikes.
 *   - AST + grep PRECISION per candidate: for the top files, print indexed
 *     symbols (with line numbers) AND a filtered scan of body lines that contain
 *     the query terms (def/class/assignment lines first). The nested defs the
 *     parser cannot see and the `editable=False`-style context both show up here,
 *     inline — so the agent answers without a follow-up Read.
 *
 * Recall is bounded by the terms it is given: a one-token query cannot
 * out-rank lookalikes. The skill instructs the agent to pass every salient
 * identifier from the task — that is the load-bearing half of this command.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { CodebaseIndex, IndexedFile, SymbolNode } from '../types.js';
import type { FoldedNote } from '../kb/types.js';
import { deriveRelatedFiles } from '../indexer/content-tokens.js';
import { resolveRg, invalidateRg, type RgBinary } from './searcher.js';
import { loadAll, notebookExists } from '../kb/store.js';
import { NOTES_REL } from '../kb/raw-log.js';
import { stampAnchors } from '../kb/freshness.js';
import { isVendorOrMinified } from '../indexer/vendor.js';
import { applyOrder, prefetchQueryVec, queryShape, rerankTop, W_PROMPT, W_PROSE, type RerankResult } from '../embedder/rerank.js';
import { embedderDisabled } from '../../hooks/embed-client.mjs';

/**
 * Candidate search is portable by design — no hard dependency on any external
 * binary. Ripgrep resolution (env var → PATH → bundled @vscode/ripgrep →
 * editor-app copies) lives in searcher.ts; below it we fall back so the
 * command never silently returns empty:
 *   rg → git grep → grep → in-process scan of indexed files.
 * The chosen backend is probed once per process (rg additionally persists
 * across processes via ~/.coldstart/searcher.json).
 */
type Searcher =
  | { kind: 'rg'; rg: RgBinary }
  | { kind: 'gitgrep' }
  | { kind: 'grep' }
  | { kind: 'node' };
let _searcher: Searcher | null = null;

/** Per-term scans run concurrently up to this cap, each scan single-threaded.
 * Measured (jmri): 3 concurrent threads=1 git greps ≈ one combined pass (2.85s
 * vs 2.65s) WITH per-term attribution, vs 0.7-2.5s × N terms sequentially. */
const SCAN_CONCURRENCY = 4;

function probe(bin: string, args: string[], cwd: string, requireSuccess = false): boolean {
  try {
    execFileSync(bin, args, { cwd, stdio: 'ignore', timeout: 4000, windowsHide: true });
    return true;
  } catch (e: unknown) {
    if (requireSuccess) return false;
    // ENOENT = binary absent (unusable); any other exit = present but errored (usable)
    return (e as { code?: string }).code !== 'ENOENT';
  }
}

function pickSearcher(root: string): Searcher {
  if (_searcher) return _searcher;
  const rg = resolveRg();
  if (rg) _searcher = { kind: 'rg', rg };
  // The git probe MUST require exit 0: `rev-parse --is-inside-work-tree` is the
  // work-tree test itself. With the lenient rule, any non-git root picked
  // gitgrep, every `git grep` then failed, and find's body-content lane
  // silently vanished (name/symbol matches only).
  else if (probe('git', ['rev-parse', '--is-inside-work-tree'], root, true)) _searcher = { kind: 'gitgrep' };
  else if (probe('grep', ['--version'], root)) _searcher = { kind: 'grep' };
  else _searcher = { kind: 'node' };
  return _searcher;
}

const MAX_CANDIDATES_LISTED = 12;
const DETAIL_TOP = 3; // top files get an inline convergence preview; the rest list as bare paths

// Convergence-preview parameters (denoise hub files: show where the rarest terms cluster).
const WINDOW = 3;            // lines each side counted for local term convergence
const RARE_FRAC = 0.05;      // a term is a discriminator if it hits < 5% of candidate files
const MAX_PREVIEW_LINES = 8; // total body lines shown per file
const MAX_CLUSTERS = 2;      // distinct match regions shown per file
const IMPORT_RE =
  /^\s*(import\b|from\s+[\w.]+\s+import\b|export\s+[^=]*\bfrom\b|(?:const|let|var)\s+[^=]*=\s*require\s*\(|require\s*\(|use\s+[\w:\\]+|using\s+[\w.]+|#include\b|@import\b)/;

/** Prose/doc files (release notes, READMEs). They mention every term in plain
 * text and otherwise out-rank the source file the agent is actually looking for,
 * so they're partitioned into a secondary list rather than competing with code. */
const DOC_EXT = /\.(md|markdown|rst|txt|adoc|rdoc)$/i;
const isDoc = (rel: string): boolean => DOC_EXT.test(rel);
const MAX_DOC_CANDIDATES = 4;

/** Stylesheets match style vocabulary (sidebar/nav/menu as class names) and crowd code queries,
 * but ARE the right answer for a genuine CSS task — so they're partitioned into a bare list
 * (no preview, no evidence sentence) rather than dropped. SCSS is the source, never single it out. */
const STYLE_EXT = /\.(css|scss|sass|less)$/i;
const isStyle = (rel: string): boolean => STYLE_EXT.test(rel);
const MAX_STYLE_CANDIDATES = 4;

/** Minified bundles and vendored third-party trees are never the human-readable answer: a minified
 * file matches many terms on one giant line (inflating coverage) and previews as noise. Detected by
 * path (vendored tree / *.min.*) OR by content shape — chars-per-line ≫ real source (minified bundles
 * run 2700-43000 cpl, real source p99 ≈ 600), which catches un-suffixed bundles like nifty.js that the
 * path rule misses. Scoped to script/style languages so data/config files and golds are never touched.
 * Index-only (lineCount/tokenEstimate), NO file read. */
// isVendorOrMinified lives in src/indexer/vendor.ts (shared with the embedder's sketchFilter)

/**
 * Pass 1 — import co-citation among the candidate set (precision relations).
 *
 * For the files we're about to list, compute how they relate TO EACH OTHER via the
 * import graph, so the page can say "consumed by graph.py" instead of leaving the
 * agent to infer it. Three relations, strongest first:
 *   - consumes / consumedBy: a DIRECT import edge between two candidates (a fact).
 *   - siblings: two candidates share a non-hub import neighbour (co-citation). A
 *     shared neighbour imported by > HUB_DEGREE files is a utility hub, not evidence
 *     of relatedness, so it's discounted (offline: hub-discounted co-citation degree
 *     separated gold from lookalikes 2.05×; raw degree did not).
 * Index-only (outEdges/inEdges/importedByCount), NO file reads.
 */
const HUB_DEGREE = 30;
interface ImportRel { consumes: string[]; consumedBy: string[]; siblings: string[]; }

function computeImportRelations(index: CodebaseIndex, candidates: string[]): Map<string, ImportRel> {
  const candSet = new Set(candidates);
  // Non-hub neighbour signature per candidate: low-fanin import targets + low-fanout importers.
  // Importer ids are namespaced ('<' prefix) so a shared target and a shared importer never collide.
  const sig = new Map<string, Set<string>>();
  for (const c of candidates) {
    const s = new Set<string>();
    for (const t of index.outEdges.get(c) ?? []) {
      const f = index.files.get(t);
      if (f && f.importedByCount <= HUB_DEGREE) s.add(t);
    }
    for (const p of index.inEdges.get(c) ?? []) {
      if ((index.outEdges.get(p) ?? []).length <= HUB_DEGREE) s.add('<' + p);
    }
    sig.set(c, s);
  }
  const rels = new Map<string, ImportRel>();
  for (const c of candidates) {
    const outs = new Set(index.outEdges.get(c) ?? []);
    const ins = new Set(index.inEdges.get(c) ?? []);
    const consumes: string[] = [], consumedBy: string[] = [], siblings: string[] = [];
    const sc = sig.get(c)!;
    for (const d of candidates) {
      if (d === c) continue;
      if (outs.has(d)) { consumes.push(d); continue; }
      if (ins.has(d)) { consumedBy.push(d); continue; }
      const sd = sig.get(d)!;
      let shared = false;
      for (const n of sc) if (sd.has(n)) { shared = true; break; }
      if (shared) siblings.push(d);
    }
    rels.set(c, { consumes, consumedBy, siblings });
    void candSet;
  }
  return rels;
}

/** A file's symbol names, lowercased + separator-folded ONCE (keyed on the symbols array, so a re-parsed file is
 * folded afresh). The name channel tests every term against every symbol of every file, in three places; folding per
 * test was ~350 ms of a 13-term JMRI prompt. */
const foldedNamesCache = new WeakMap<readonly { name: string }[], string[]>();
function foldedNames(file: { symbols: readonly { name: string }[] }): string[] {
  let v = foldedNamesCache.get(file.symbols);
  if (!v || v.length !== file.symbols.length) { v = file.symbols.map((s) => foldSep(s.name.toLowerCase())); foldedNamesCache.set(file.symbols, v); }
  return v;
}

/** Separator-fold for the NAME/PATH/SYMBOL channels: query vocabulary and code
 * naming disagree on separators for the same compound — `spatial-view` vs
 * `spatial_view` vs `SpatialView` vs `spatialview` are one concept. Folding
 * `-`/`_` out of BOTH sides makes those channels separator-invariant (a strict
 * superset of the literal matches). Body/grep matching stays literal — text is
 * matched as written. (Root-caused from the q16 three-arm trace: the gold
 * migration ranked tail-[1/3] purely because the agent hyphenated its query.) */
export function foldSep(s: string): string {
  return s.replace(/[-_]/g, '');
}

/** Clean a raw query into distinct, matchable terms (identifiers ≥3 chars). */
export function parseTerms(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of raw.split(/[\s[\]|,()'".]+/)) {
    if (w.length < 3 || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(w)) continue;
    const key = w.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(w);
  }
  return out;
}

/** argv for one single-threaded per-term scan (they parallelize ACROSS terms). */
function scanArgv(searcher: Exclude<Searcher, { kind: 'node' }>, term: string): { bin: string; args: string[]; argv0?: string } {
  switch (searcher.kind) {
    case 'rg':
      // `-j2`: two worker threads per scan — bounded so N concurrent finds can't
      // thrash (unbounded default threads was the original mechanism, see PR#46),
      // but measured on jmri/M1: -j1 3-term recall 1.04s, -j2 0.60s, -j4 0.70s
      // with sys-time blowup. 12 simultaneous -j2 scans finish in 0.8s — no thrash.
      // rg skips .gitignore'd + binary files and searches untracked by default.
      return { bin: searcher.rg.bin, args: ['-l', '-i', '-F', '-j', '2', '--', term, '.'], ...(searcher.rg.argv0 ? { argv0: searcher.rg.argv0 } : {}) };
    case 'gitgrep':
      // `-c grep.threads=1`: same bounded-threads reasoning as rg -j1 above.
      // `--untracked`: also search new, uncommitted files — the index includes them
      // (the keeper watches live edits), but plain `git grep` only sees tracked files.
      return { bin: 'git', args: ['-c', 'grep.threads=1', 'grep', '--untracked', '-l', '-i', '-F', '-I', '-e', term] };
    case 'grep':
      return { bin: 'grep', args: ['-r', '-l', '-i', '-F', '-I', '--', term, '.'] };
  }
}

/**
 * One line of scanner output → a file id that can be looked up in the index.
 *
 * Searchers are given `.` as their search root and echo it back in every hit:
 * `./src/a.ts` on POSIX, but `.\src\a.ts` on Windows. Only `./` used to be
 * stripped, so on Windows EVERY scanned path kept its `.\` prefix and its
 * backslashes, matched nothing in `index.files` (keyed by forward-slash ids),
 * and the whole repo-wide recall pass silently returned zero coverage — no
 * grep-recall in `find`, no `near` relations, and absence notes could never be
 * re-verified.
 *
 * Backslash translation is win32-only on purpose: on POSIX a backslash is a
 * legal filename character, so rewriting it there would corrupt real paths.
 */
function normalizeScanPath(line: string): string {
  let s = line.trim();
  if (!s) return '';
  if (process.platform === 'win32') s = s.split('\\').join('/');
  return s.replace(/^\.\//, '');
}

/** Run one external scan; repo-relative paths, [] on no-match, null on SPAWN failure
 * (binary vanished — distinct from exit 1 so the caller can re-resolve rg). */
function listFilesExternal(searcher: Exclude<Searcher, { kind: 'node' }>, root: string, term: string): Promise<string[] | null> {
  const { bin, args, argv0 } = scanArgv(searcher, term);
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(argv0 ? { argv0 } : {}),
      },
      (err, stdout) => {
        // execFile err: string `code` (ENOENT/EACCES) = spawn-level failure;
        // numeric `code` = the tool ran and exited non-zero (= no matches).
        if (err && typeof (err as { code?: unknown }).code === 'string') return resolve(null);
        resolve((stdout ?? '').split('\n').map((l) => normalizeScanPath(l)).filter(Boolean));
      },
    );
  });
}

/**
 * ripgrep body lane in ONE pass (replaces one repo-wide scan per term).
 *
 * Per-term scans running side by side contend badly on a big checkout: jmri (33k files rg sees, M1 Pro,
 * 2026-11-25), 13 terms = 8.25 s at SCAN_CONCURRENCY 4 (one scan alone ≈ 0.4 s, four at once ≈ 2.7 s),
 * vs 0.7 s for one `rg -l` carrying every term. That one pass lists the files containing ANY term — exactly
 * the union of the per-term lists, same .gitignore/binary/hidden rules — and each INDEXED candidate is
 * then read once and tested per term, so the per-term sets are the same as before.
 * `rg -o` attribution is NOT a substitute: multi-pattern matches are non-overlapping, so a term sharing
 * a character with its neighbour is hidden ("panelogix" reports `panel`, never `logix`).
 * COLDSTART_FIND_SCAN=perterm restores the per-term scans (A/B + escape hatch).
 */
const COMBINED_SCAN_THREADS = 4;
// ASCII only: the per-term test below is JS lowercase + substring, which matches rg -i's Unicode simple case
// folding for ASCII needles once ſ (U+017F → s) and K (U+212A → k, handled by toLowerCase) are folded.
const ASCII_TERM = /^[\x20-\x7e]+$/;
function useCombinedScan(terms: readonly string[]): boolean {
  return process.env['COLDSTART_FIND_SCAN'] !== 'perterm' && terms.length > 1 && terms.every((t) => ASCII_TERM.test(t));
}
const foldForMatch = (text: string): string => {
  const low = text.toLowerCase();
  return low.includes('ſ') ? low.replace(/ſ/g, 's') : low;
};
/** Decode the way rg searches: a UTF-16 BOM means UTF-16 (rg transcodes it), anything else is read as UTF-8. */
function decodeLikeRg(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le', 2);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))); // copy, even length, then BE → LE
    return body.swap16().toString('utf16le');
  }
  return buf.toString('utf8');
}

/**
 * Which of `lowers` occur in an already-lowercased text, in ONE pass. Replaces one `includes()` per term: a term the
 * file lacks cost a full read of the file each, so 13 terms meant ~12 full scans per file (JMRI, 20.8k files /
 * 262 MB: 1252 ms → 485 ms, identical sets). Exact, not an approximation: the regex reports the leftmost match and
 * the scan restarts one char after each match START, so every position where any term begins is visited; at a
 * position the longest term wins (alternation is longest-first) and every shorter term that is its prefix is marked
 * with it ("codebase" also marks "code"). Stops once every term not in `skip` is found. Returns ascending indices.
 */
export function makeTermMatcher(lowers: readonly string[]): (text: string, skip?: ReadonlySet<number>) => number[] {
  const idxsOf = new Map<string, number[]>();
  lowers.forEach((t, k) => { const a = idxsOf.get(t); if (a) a.push(k); else idxsOf.set(t, [k]); });
  const always = idxsOf.get('') ?? []; // includes('') is always true
  const distinct = [...idxsOf.keys()].filter((t) => t).sort((a, b) => b.length - a.length);
  const marks = new Map<string, number[]>(); // matched text → every term index it proves present
  for (const t of distinct) marks.set(t, distinct.filter((p) => t.startsWith(p)).flatMap((p) => idxsOf.get(p)!));
  const re = distinct.length ? new RegExp(distinct.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  return (text, skip) => {
    const found = new Set<number>(always);
    let need = 0;
    for (let k = 0; k < lowers.length; k++) if (!found.has(k) && !skip?.has(k)) need++;
    if (re && need > 0) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        for (const k of marks.get(m[0])!) if (!found.has(k)) { found.add(k); if (!skip?.has(k)) need--; }
        if (need === 0) break;
        re.lastIndex = m.index + 1;
      }
    }
    return [...found].sort((a, b) => a - b);
  };
}

/** fileId → indices (into `lowers`) of the terms its body contains; null on rg SPAWN failure. `known(rel)` = term
 * indices the file already has from its path/symbol names: they add nothing to its term SET, so the body scan may
 * stop without proving them (it still reports them when it happens to see them). */
function scanCombinedRg(rg: RgBinary, root: string, index: CodebaseIndex, lowers: readonly string[], known?: (rel: string) => ReadonlySet<number> | undefined): Promise<Map<string, number[]> | null> {
  const match = makeTermMatcher(lowers);
  const args = ['-l', '-i', '-F', '-j', String(COMBINED_SCAN_THREADS)];
  for (const t of lowers) args.push('-e', t);
  args.push('--', '.');
  // STREAMED: each path is read + matched as rg prints it, so the Node pass runs while rg is still walking the repo
  // instead of after it (rg -l alone ≈ 0.45 s on JMRI, idle time for Node when it waited for the whole list).
  // Worker threads were measured and rejected 2026-11-30 (JMRI, 25 prompts): 1 worker slower, 2 workers -210 ms for
  // +650 ms CPU, 3-4 no further gain (rg's walk + this thread's dispatch become the floor).
  return new Promise((resolve) => {
    const out = new Map<string, number[]>();
    let buf = '';
    let settled = false;
    const onLine = (line: string): void => {
      const rel = normalizeScanPath(line);
      const file = rel ? index.files.get(rel) : undefined;
      if (!file) return; // only indexed files count (same as add())
      let text: string;
      try { text = foldForMatch(decodeLikeRg(readFileSync(file.path))); } catch { return; }
      const idxs = match(text, known?.(rel));
      if (idxs.length) out.set(rel, idxs);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(rg.bin, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...(rg.argv0 ? { argv0: rg.argv0 } : {}) });
    } catch { resolve(null); return; }
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    // spawn-level failure (ENOENT/EACCES) → null, so the caller re-resolves the searcher (as before)
    child.on('error', () => { if (!settled) { settled = true; resolve(null); } });
    child.on('close', () => {
      if (settled) return;
      settled = true;
      if (buf) onLine(buf);
      resolve(out);
    });
  });
}

/** Map with a concurrency cap; results stay index-aligned with `items`. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Build term-coverage per indexed file. External searchers run per-term; the
 * Node fallback reads each indexed file once and tests all terms together.
 * Only files present in the index count (restricts to indexed code files).
 */
export async function collectCoverage(index: CodebaseIndex, root: string, terms: string[]): Promise<Map<string, Set<string>>> {
  const coverage = new Map<string, Set<string>>();
  const add = (rel: string, term: string): void => {
    if (!index.files.has(rel)) return;
    let s = coverage.get(rel);
    if (!s) { s = new Set(); coverage.set(rel, s); }
    s.add(term);
  };

  const lowers = terms.map((t) => t.toLowerCase());

  // (B) is index-only, so it is computed first: a term a file already has by path/symbol name needs no body proof
  // (the body scan below may stop without it). It is still ADDED after (A), as before.
  const folded = lowers.map(foldSep);
  const nameHits = new Map<string, Set<number>>();
  for (const [rel, file] of index.files.entries()) {
    const fpath = foldSep(rel.toLowerCase());
    for (let i = 0; i < terms.length; i++) {
      const t = folded[i];
      if (fpath.includes(t) || foldedNames(file).some((n) => n.includes(t))) {
        let s = nameHits.get(rel);
        if (!s) { s = new Set(); nameHits.set(rel, s); }
        s.add(i);
      }
    }
  }
  const known = (rel: string): ReadonlySet<number> | undefined => nameHits.get(rel);

  // (A) body-content matches — what grep sees.
  let searcher = pickSearcher(root);
  // false = the persisted rg failed to SPAWN (vanished); nothing has been added yet in that case
  const scanOnce = async (s: Exclude<Searcher, { kind: 'node' }>): Promise<boolean> => {
    if (s.kind === 'rg' && useCombinedScan(terms)) {
      const hit = await scanCombinedRg(s.rg, root, index, lowers, known);
      if (!hit) return false;
      for (const [rel, idxs] of hit) for (const k of idxs) add(rel, terms[k]);
      return true;
    }
    // per-term scans run concurrently (capped)
    const results = await mapLimit(terms, SCAN_CONCURRENCY, (t) => listFilesExternal(s, root, t));
    if (s.kind === 'rg' && results.some((r) => r === null)) return false;
    for (let i = 0; i < terms.length; i++) {
      for (const rel of results[i] ?? []) add(rel, terms[i]);
    }
    return true;
  };
  if (searcher.kind !== 'node' && !(await scanOnce(searcher))) {
    // The persisted rg vanished (app uninstalled, binary moved). Drop the
    // record, re-resolve the whole chain once, and rerun the scan. A second
    // failure leaves the body lane empty (name/path matches only), as before.
    invalidateRg();
    _searcher = null;
    searcher = pickSearcher(root);
    if (searcher.kind !== 'node') await scanOnce(searcher);
  }
  if (searcher.kind === 'node') {
    // Pure-Node fallback: one read per indexed file, all terms tested at once.
    const match = makeTermMatcher(lowers);
    for (const [rel, file] of index.files.entries()) {
      let text: string;
      try { text = readFileSync(file.path, 'utf8').toLowerCase(); } catch { continue; }
      for (const i of match(text, known(rel))) add(rel, terms[i]);
    }
  }

  // (B) name/path/symbol matches — the signal grep CANNOT see. A file whose
  // distinguishing token is its own filename (e.g. 11726_join_tile_nodegroup.py)
  // or a declared symbol name is invisible to a body-content grep; without this
  // it sinks into a wall of equal-coverage lookalikes. This restores the
  // declared-name index that the two-tool GO surface ranked on.
  // Separator-folded: `spatial-view` must hit `spatial_view_…filter.py`. Computed above (nameHits).
  for (const [rel, idxs] of nameHits) for (const i of [...idxs].sort((a, b) => a - b)) add(rel, terms[i]);
  return coverage;
}

/** Per-term document frequency over the candidate set (how many candidate files contain each term).
 * This is the rarity signal: a low-DF term is a discriminator, a high-DF term ("view" → 45% of files)
 * is noise that should neither rank a file nor light up a body line. */
function docFreq(coverage: Map<string, Set<string>>, terms: string[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const t of terms) df.set(t, 0);
  for (const set of coverage.values()) {
    for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return df;
}

/** Mark comment-only and docstring lines so they don't count as content matches — this is what kills
 * the "view"⊂"review" docstring noise and prose hits. Approximate (line-based) but cheap and language-agnostic. */
function excludedLines(lines: string[]): boolean[] {
  const ex = new Array<boolean>(lines.length).fill(false);
  let inTriple = false;
  let delim = '';
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (inTriple) {
      ex[i] = true;
      if (s.includes(delim)) inTriple = false;
      continue;
    }
    const m = s.match(/("""|''')/);
    if (m) {
      ex[i] = true;
      if ((s.split(m[1]).length - 1) % 2 === 1) { inTriple = true; delim = m[1]; }
      continue;
    }
    if (/^(#|\/\/|\/\*|\*|<!--|;;|--\s)/.test(s)) ex[i] = true;
  }
  return ex;
}

/** Innermost indexed symbol whose line range contains `line` (1-based) — used to LABEL a preview
 * cluster with its scope (e.g. "in class ResourceInstance"), not to print the whole symbol list. */
function enclosing(file: IndexedFile, line: number): SymbolNode | null {
  let best: SymbolNode | null = null;
  for (const s of file.symbols) {
    if (s.startLine <= line && line <= s.endLine) {
      if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
    }
  }
  return best;
}

/**
 * Convergence preview: instead of dumping every line that mentions a term (which floods hub files
 * like models.py with matches from unrelated classes), score each matched line by RARITY-WEIGHTED
 * LOCAL CONVERGENCE — sum of 1/DF over the distinct query terms within ±WINDOW lines. The answer is
 * where the rare terms co-locate; scattered single-common-term matches score ~20-60× lower and drop out.
 * A matched line that is an import statement is boosted and annotated with its resolved target, because
 * it both marks a usage and points at the definition file.
 */
function convergencePreview(
  file: IndexedFile,
  terms: string[],
  df: Map<string, number>,
  nFiles: number,
  specToTarget: Array<{ spec: string; target: string }>,
): string[] {
  let text: string;
  try { text = readFileSync(file.path, 'utf8'); } catch { return []; }
  const lines = text.split('\n');
  const excl = excludedLines(lines);
  const lterms = terms.map((t) => t.toLowerCase());
  const weight = (t: string): number => nFiles / Math.max(1, df.get(t) ?? nFiles);
  const isRare = (t: string): boolean => (df.get(t) ?? nFiles) / nFiles < RARE_FRAC;

  // terms present in each non-excluded line
  const inLine: string[][] = lines.map((l, i) => {
    if (excl[i]) return [];
    const low = l.toLowerCase();
    return terms.filter((_t, k) => low.includes(lterms[k]));
  });

  interface Hit { line: number; score: number; }
  const hits: Hit[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (inLine[i].length === 0) continue;
    const windowTerms = new Set<string>();
    for (let j = Math.max(0, i - WINDOW); j <= Math.min(lines.length - 1, i + WINDOW); j++) {
      for (const t of inLine[j]) windowTerms.add(t);
    }
    // keep only discriminating lines: ≥2 distinct terms nearby, OR a rare term on the line itself.
    // (drops `resourceinstanceid` in an unrelated class — one common term, no neighbours.)
    if (windowTerms.size < 2 && !inLine[i].some(isRare)) continue;
    let score = 0;
    for (const t of windowTerms) score += weight(t);
    if (IMPORT_RE.test(lines[i])) score *= 1.5;
    hits.push({ line: i, score });
  }
  if (hits.length === 0) return [];

  // cluster kept hits by proximity, then rank clusters by peak score
  hits.sort((a, b) => a.line - b.line);
  const clusters: Hit[][] = [];
  for (const h of hits) {
    const last = clusters[clusters.length - 1];
    if (last && h.line - last[last.length - 1].line <= WINDOW) last.push(h);
    else clusters.push([h]);
  }
  const peakOf = (c: Hit[]): number => Math.max(...c.map((h) => h.score));
  clusters.sort((a, b) => peakOf(b) - peakOf(a));

  const out: string[] = [];
  let shown = 0;
  for (const cluster of clusters.slice(0, MAX_CLUSTERS)) {
    if (shown >= MAX_PREVIEW_LINES) break;
    const peak = cluster.reduce((a, b) => (b.score > a.score ? b : a));
    const sym = enclosing(file, peak.line + 1);
    out.push(sym
      ? `   in ${sym.kind} ${sym.name} [L${sym.startLine}-${sym.endLine}]:`
      : `   near L${peak.line + 1}:`);
    const lineSet = new Set(cluster.map((h) => h.line));
    const start = Math.max(0, cluster[0].line - 1);              // one context line above
    const end = Math.min(lines.length - 1, cluster[cluster.length - 1].line + 1); // and below
    for (let i = start; i <= end && shown < MAX_PREVIEW_LINES; i++) {
      if (excl[i] && !lineSet.has(i)) continue;   // skip comment context, keep comment only if it's a hit
      const raw = lines[i].trim().slice(0, 120);
      if (!raw) continue;
      let suffix = '';
      if (IMPORT_RE.test(lines[i])) {
        const tgt = specToTarget.find((st) => st.spec && lines[i].includes(st.spec));
        if (tgt) suffix = `   → defined in ${tgt.target}`;
      }
      out.push(`     L${i + 1}: ${raw}${suffix}`);
      shown++;
    }
  }
  return out;
}

// Notebook lane: agent-authored knowledge about a previewed file, shown at
// the point where the read decision is made (49% of gold answer files were
// note-anchored after one 27-question run). Evidence, not instruction — a
// title + gist + freshness stamp; whether the file still needs opening stays
// the agent's call. One note per file: file-note summary beats flow-step role
// beats lesson title.
export function buildNoteMap(root: string, lterms: string[]): Map<string, { note: FoldedNote; role?: string }> {
  const out = new Map<string, { note: FoldedNote; role?: string; rank: number; hits: number }>();
  if (!notebookExists(root)) return out;
  let notes: FoldedNote[];
  try { notes = loadAll(root).notes; } catch { return out; }
  for (const note of notes) {
    if (note.status !== 'active') continue;
    const rank = note.type === 'file' ? 0 : note.type === 'flow' ? 1 : 2;
    // Hub files anchor many notes — pick the one the QUERY is about (term
    // hits on the note's declared identity), not just the "best" type. An
    // off-topic annotation on a hub file is noise, not evidence. A file
    // note's identity includes its facet SYMBOLS: a query naming GraphModel
    // is about the models.py file note even though its title is just the
    // path — without them, any flow sharing one query word steals the slot
    // from the note that holds the answer.
    const name = foldSep([note.title,
      ...(note.type === 'file' ? note.facets.map((f) => f.symbol) : [])].join(' ').toLowerCase());
    const hits = lterms.filter((t) => name.includes(foldSep(t))).length;
    for (const a of note.anchors) {
      const cur = out.get(a.path);
      if (cur && (cur.hits > hits || (cur.hits === hits && cur.rank <= rank))) continue;
      const role = note.type === 'flow' ? note.steps.find((s) => s.path === a.path)?.role : undefined;
      out.set(a.path, { note, role, rank, hits });
    }
  }
  return out;
}

/** First sentence (or first ~n chars) of a prose blob — the agent-authored
 *  summary opener, which prompt v4 makes carry the file's non-obvious point. */
function firstSentence(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  const stop = t.search(/[.!?](\s|$)/);
  const cut = stop >= 20 ? t.slice(0, stop + 1) : t;
  return cut.length > n ? cut.slice(0, n) + '…' : cut;
}

/** Empty line → the caller drops it: a Summary: that only restates the path is
 *  noise, not evidence (a file note's title IS the path).
 *  `summary` — the gist is summary-grade prose (a single's body sentence or a
 *  query-matched facet detail): a past agent's verified description of THIS
 *  file. find then drops the convergence preview for the file — the summary
 *  IS the preview (user ruling 2026-07-06: file summaries live in find; flows
 *  live in kb search). Stale notes still surface — most of a note survives
 *  an edit — with [evidence changed] marking what to re-verify. */
export function noteLine(root: string, rel: string, entry: { note: FoldedNote; role?: string }, lterms: string[] = []): { line: string; summary: boolean } {
  const { note, role } = entry;
  const clamp = (s: string, n: number): string => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  };
  let gist = '';
  let summary = false;
  if (note.type === 'flow') {
    // Full role text — the step role is the flow's statement about THIS
    // file, and a clamp cuts exactly at the payload (q8 replay evidence).
    const roleTxt = role ? role.replace(/\s+/g, ' ').trim() : '';
    gist = `part of "${clamp(note.title, 80)}"${roleTxt ? ` — ${roleTxt}` : ''}`;
  } else if (note.type === 'file') {
    // Hub whose facet the query names → that facet's FULL detail (it replaces
    // the preview, so untruncated is still a net page shrink; a clamp only
    // hides the payload — 11-transcript replay showed agents never fetch the
    // full note off a teaser line). Single → the WHOLE body: at ~400B the
    // body IS the note (user ruling 2026-07-07). Otherwise the hub's symbol
    // inventory (what the note knows, one lookup away).
    const matched = lterms.length
      ? note.facets.find((f) => { const fs = foldSep(f.symbol.toLowerCase()); return lterms.some((t) => fs.includes(foldSep(t))); })
      : undefined;
    const prose = (note.summary || note.body || '').replace(/\s+/g, ' ').trim();
    if (matched) { gist = `${matched.symbol} — ${matched.detail.replace(/\s+/g, ' ').trim()}`; summary = true; }
    else if (prose && note.character === 'single') { gist = prose; summary = true; }
    else if (prose) { gist = firstSentence(prose, 220); summary = true; }
    else if (note.facets.length) gist = clamp(`facets: ${note.facets.map((f) => f.symbol).join(', ')}`, 150);
    else return { line: '', summary: false }; // nothing beyond the path — silence over noise
  } else {
    gist = `${note.kind ?? 'lesson'}: ${clamp(note.title, 130)}`;
  }
  const anchor = note.anchors.find((a) => a.path === rel);
  const state = anchor ? stampAnchors(root, [anchor])[0]?.state : undefined;
  const fresh = state === 'fresh' ? ' [fresh]' : state === 'changed' || state === 'missing' ? ' [evidence changed]' : '';
  // "Summary:" (user ruling 2026-07-08): a past agent's high-level overview of
  // THIS file — and the full note is a real markdown file the reader can open
  // directly. A path is the one pointer agents reliably follow (grep→Read is
  // trained-in; "re-search by title words" measurably is not).
  return { line: `   Summary: ${gist}${fresh} · full note: ${NOTES_REL}/${note.id}.md`, summary };
}

export interface FindOpts {
  /** prompt-time injection: the FULL user prompt to embed for the re-rank (terms are the reduced prompt) */
  embedQuery?: string;
  cacheDir?: string;
  rerankBudgetMs?: number;
  /** reuse a ranking already computed for this query (prompt-time recall ranked files first) — no second scan */
  ranking?: FileRanking;
  /** blocks-only mode (prompt-time recall): render find's top-file block (▸ header, Role, Read, Wired, Summary or
   *  preview) for exactly these files in this order, nothing else. Files the query never matched are skipped. */
  blocksFor?: string[];
}

/** find's ranking, without the page: lexical score + optional embedding re-rank. Shared by `find` (buildRichPage)
 *  and the retrieval engine (src/retrieve/), so both rank files with exactly the same code. */
export interface FileRanking {
  terms: string[];
  coverage: Map<string, Set<string>>;
  df: Map<string, number>;
  nFiles: number;
  lterms: string[];
  flterms: string[];
  rareTerms: string[];
  idf: (t: string) => number;
  score: (rel: string) => number;
  ranked: [string, Set<string>][];
  rr: RerankResult | null;
  rerankW: number;
}

export async function rankFiles(index: CodebaseIndex, root: string, rawQuery: string, opts: FindOpts = {}): Promise<FileRanking | { empty: 'no-terms' | 'no-match'; terms: string[] }> {
  const terms = parseTerms(rawQuery);
  if (terms.length === 0) return { empty: 'no-terms', terms };
  // The re-rank's query vector is requested BEFORE the scan so the daemon round trip (~100 ms) overlaps it instead of
  // following it. Same vector, same order; COLDSTART_RETRIEVE_SERIAL=1 restores ask-after-scan (A/B).
  const rerankW = opts.embedQuery !== undefined ? W_PROMPT : queryShape(rawQuery) === 'prose' ? W_PROSE : 0;
  const queryVec = rerankW > 0 && !embedderDisabled() && process.env['COLDSTART_RETRIEVE_SERIAL'] !== '1'
    ? prefetchQueryVec(opts.embedQuery ?? rawQuery, Math.max(opts.rerankBudgetMs ?? 300, 2500))
    : undefined;

  // 1. grep-recall: term → indexed files, accumulate distinct-term coverage.
  const coverage = await collectCoverage(index, root, terms);

  if (coverage.size === 0) return { empty: 'no-match', terms };

  const df = docFreq(coverage, terms);
  const nFiles = index.files.size;
  const lterms = terms.map((t) => t.toLowerCase());
  const flterms = lterms.map(foldSep); // name/path/symbol channels match separator-folded
  const rareTerms = terms.filter((t) => (df.get(t) ?? nFiles) / nFiles < RARE_FRAC);

  // Rarity (BM25-style IDF): a term hitting few files is a discriminator; a common domain
  // token (order/payment/view) hits ~everything → near-zero weight. This is what makes the
  // ranker robust on domain-heavy repos and what keeps it from promoting hubs.
  const idf = (t: string): number => {
    const d = df.get(t) ?? 0;
    return Math.log(1 + (nFiles - d + 0.5) / (d + 0.5));
  };
  const maxIdf = Math.max(1, ...terms.map(idf));

  // Relevance score — index-only, NO file reads (term frequency was measured to add nothing
  // once name/path are in play; see find-ranking sim). Binary term-coverage sets the tier;
  // within/across tiers a file is lifted by rarity-weighted evidence that a term NAMES a
  // declared symbol here (definition signal) or appears in the PATH. Length-free + IDF-weighted,
  // so the 2700-line hub gets no edge. (Offline: top-12 recall 67%→79%, hub-misfires ~halved.)
  const NAME_W = 3, PATH_W = 2;
  const scoreCache = new Map<string, number>();
  const score = (rel: string): number => {
    let v = scoreCache.get(rel);
    if (v !== undefined) return v;
    const file = index.files.get(rel)!;
    const fpathLow = foldSep(rel.toLowerCase());
    let boost = 0;
    for (let k = 0; k < terms.length; k++) {
      const t = flterms[k];
      if (!t) continue;
      if (foldedNames(file).some((n) => n.includes(t))) boost += NAME_W * idf(terms[k]);
      if (fpathLow.includes(t)) boost += PATH_W * idf(terms[k]);
    }
    v = coverage.get(rel)!.size * 3 + boost / maxIdf;
    scoreCache.set(rel, v);
    return v;
  };

  // rank: relevance score desc, then path (stable). importedBy dropped — centrality was the hub trap.
  let ranked = [...coverage.entries()].sort((a, b) => {
    const d = score(b[0]) - score(a[0]);
    return d !== 0 ? d : a[0].localeCompare(b[0]);
  });

  // Embedding re-rank of the top 25 (src/embedder/rerank.ts): prose-shaped agent queries, or prompt-time injection
  // (embedQuery). Needs the embedder opt-in; anything missing → null → today's order, untouched.
  const rr = rerankW > 0
    ? await rerankTop(index, root, ranked.map(([rel]) => rel), {
        weight: rerankW, queryText: opts.embedQuery ?? rawQuery, cacheDir: opts.cacheDir, budgetMs: opts.rerankBudgetMs, queryVec,
      })
    : null;
  if (rr) ranked = applyOrder(ranked, ([rel]) => rel, rr.order);
  return { terms, coverage, df, nFiles, lterms, flterms, rareTerms, idf, score, ranked, rr, rerankW };
}

// ---------------------------------------------------------------------------
// Compact blocks (prompt-time recall's files block, FindOpts.blocksFor). The injection lands on every first prompt,
// so it keeps what orients (what the file defines, a few Read pointers, Wired, the Summary's first sentence) and
// drops term bookkeeping and long previews. JMRI 25 prompts 2026-12-05: 5.15 → 2.68 KB mean, same files. `find`
// itself never uses these.
// ---------------------------------------------------------------------------
const COMPACT_ROLE_TERMS = 6, COMPACT_READ_MAX = 3, COMPACT_PREVIEW_LINES = 2, COMPACT_WIRED_MAX = 2, COMPACT_SUMMARY_CHARS = 200;

/** Role: only the `defines` / `named for` clauses (imports/mentions dropped), at most COMPACT_ROLE_TERMS terms in all. */
export function compactRole(role: string): string {
  let left = COMPACT_ROLE_TERMS;
  return role.split('; ').filter((s) => s.startsWith('defines ') || s.startsWith('named for ')).map((s) => {
    const [head, ...rest] = s.split(' `'), items = rest.map((x) => '`' + x.replace(/,\s*$/, ''));
    const keep = items.slice(0, Math.max(0, left)); left -= keep.length;
    return keep.length ? `${head} ${keep.join(', ')}${items.length > keep.length ? ', …' : ''}` : '';
  }).filter(Boolean).join('; ');
}

/** Read: the first COMPACT_READ_MAX symbols, `Cls.method [L1-9]` → `method [L1-9]` (the path names the class), + count. */
export function compactRead(syms: readonly string[]): string {
  const keep = syms.slice(0, COMPACT_READ_MAX).map((s) => s.replace(/^[A-Za-z_$][\w$]*\.(?=[\w$]+ \[)/, ''));
  return keep.join(', ') + (syms.length > keep.length ? `, … (+${syms.length - keep.length})` : '');
}

/** Wired: at most COMPACT_WIRED_MAX names per relation (used by / uses / near). */
export function compactWired(rt: string): string {
  return rt.split(' · ').map((seg) => {
    const names = seg.match(/`[^`]+`/g) ?? [];
    return names.length > COMPACT_WIRED_MAX ? `${seg.slice(0, seg.indexOf(names[COMPACT_WIRED_MAX]) - 2)}, …` : seg;
  }).join(' · ');
}

/** Summary: its first sentence (≤ COMPACT_SUMMARY_CHARS, cut on a word) + the freshness tag and `full note:` path. */
export function compactSummary(line: string): string {
  return line.replace(/^(\s*Summary: )(.*?)((?: \[[^\]]*\])?(?: · full note: .*)?)$/, (_m, h: string, body: string, tail: string) => {
    const first = body.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? body;
    return h + (first.length > COMPACT_SUMMARY_CHARS ? cutOnWord(first.slice(0, COMPACT_SUMMARY_CHARS)) + ' …' : first) + tail;
  });
}

/** Drop the trailing partial word and the whitespace before it; no whitespace at all → unchanged.
 *  A loop, not `/\s+\S*$/` — that regex is quadratic on whitespace runs (tests/regex-safety). */
function cutOnWord(s: string): string {
  const ws = (c: string) => /\s/.test(c);
  let i = s.length;
  while (i > 0 && !ws(s[i - 1])) i--;
  if (i === 0) return s;
  while (i > 0 && ws(s[i - 1])) i--;
  return s.slice(0, i);
}

/** Preview: the first snippet only (its header + at most COMPACT_PREVIEW_LINES body lines); [] when it has no body. */
export function compactPreview(preview: readonly string[]): string[] {
  const next = preview.findIndex((l, i) => i > 0 && /^\s{0,4}\S/.test(l)); // the second snippet's header
  const first = preview.slice(0, next > 0 ? next : preview.length).slice(0, 1 + COMPACT_PREVIEW_LINES);
  return first.length > 1 ? first : [];
}

export async function buildRichPage(index: CodebaseIndex, root: string, rawQuery: string, asData = false, via = false, opts: FindOpts = {}): Promise<string> {
  const fr = opts.ranking ?? await rankFiles(index, root, rawQuery, opts);
  if ('empty' in fr) {
    return fr.empty === 'no-terms'
      ? 'find: no usable terms. Pass the salient identifiers from the task, e.g. `coldstart find ResourceInstance principaluser editable`.'
      : `find: no indexed file contains any of [${fr.terms.join(', ')}].\nThese identifiers may not exist in the repo, or be in excluded/binary files. Reformulate, or grep directly.`;
  }
  const { terms, coverage, df, nFiles, lterms, flterms, rareTerms, idf, score, ranked, rr, rerankW } = fr;

  // Per-file MATCH EVIDENCE, as a short plain-English sentence — what the file actually does with the
  // query terms, strongest signal first: declares a symbol of that name > the term is in its path >
  // the term is imported here (a consumer, not the definer) > a rare term sits in its body. Common
  // (non-discriminating) body terms are omitted — every file matches them, so listing them is the
  // noise we're cutting. `disc` (count of discriminating signals) doubles as the NOISE FLOOR:
  // disc===0 means the file matched only common words → dropped from the listing. Index-only
  // (graph edges + declared symbols), NO file reads; cached per file.
  const rareSet = new Set(rareTerms);
  const tick = (s: string): string => `\`${s}\``;
  // Does `rel` import a definition that carries `term`? A term appearing on an import line resolves
  // to an out-edge whose target file is named for the term or declares a symbol of that name. Cheap:
  // walks only this file's out-edges. Lets the sentence say "imports X" (consumer) vs "mentions X".
  const importTargetFor = (rel: string, term: string): string | null => {
    const tl = foldSep(term.toLowerCase());
    for (const tgt of index.outEdges.get(rel) ?? []) {
      if (foldSep(tgt.toLowerCase()).includes(tl)) return tgt;
      const tf = index.files.get(tgt);
      if (tf && foldedNames(tf).some((n) => n.includes(tl))) return tgt;
    }
    return null;
  };
  // Grade-1 symbol locator: for a previewed file, the DECLARED symbols whose name matches a
  // discriminating query term, with their line ranges — so the agent reads the right offset
  // instead of windowing a large file to find them. The convergence preview shows where rare
  // terms CLUSTER (often an incidental method); this shows where the NAMED symbols LIVE — the
  // agent's actual read targets. (q22 read graph.py 8× hunting for serialize/restore_state that
  // the index had located at L1965/L2098.) Index-only, NO file read. Container symbols that
  // enclose another matched symbol are dropped (keep the specific method, not the 2800-line class).
  const MATCHED_SYM_CAP = 6;
  const MATCHED_SYM_MIN_LINES = 80; // only worth it on files big enough to hunt within
  // Gate symbol matching on terms that DISCRIMINATE THIS QUERY (idf ≥ the query's median), not the
  // global 5% rare threshold: `serialize`/`restore` are common repo-wide but are exactly the symbols
  // a "graph serialize restore" query wants, while generic `graph`/`function` would flood a god-file.
  const sortedIdf = terms.map(idf).sort((a, b) => a - b);
  const medIdf = sortedIdf[Math.floor((sortedIdf.length - 1) / 2)];
  const discTermIdx = terms.map((_t, k) => k).filter((k) => idf(terms[k]) >= medIdf);

  // Structured ranking export (--json): the real score(), coverage, and per-file
  // symbol-binding (NAME channel) + path-binding for every term — so a convergence
  // characterization reads the ranker's actual numbers, not a parse of the page.
  if (asData) {
    const discSet = new Set(discTermIdx.map((k) => lterms[k]));
    const rows = ranked.slice(0, 40).map(([rel]) => {
      const file = index.files.get(rel)!;
      const fpathLow = foldSep(rel.toLowerCase());
      const defines: string[] = [], inPath: string[] = [];
      for (let k = 0; k < terms.length; k++) {
        const t = flterms[k];
        if (!t) continue;
        if (foldedNames(file).some((n) => n.includes(t))) defines.push(terms[k]);
        if (fpathLow.includes(t)) inPath.push(terms[k]);
      }
      // does a DISCRIMINATING term bind to a declared symbol here? (Signal 1)
      const defsDisc = defines.filter((t) => discSet.has(t.toLowerCase()));
      return { path: rel, score: +score(rel).toFixed(4), coverage: coverage.get(rel)!.size,
               defines, inPath, definesDiscriminating: defsDisc,
               // the page drops vendored/minified bundles outright; JSON consumers need the same verdict
               vendor: isVendorOrMinified(rel, file) };
    });
    return JSON.stringify({
      terms, nFiles, rareTerms,
      rerank: rr ? { weight: rerankW, pool: rr.pool, withVec: rr.withVec, ms: rr.ms } : null,
      discTerms: discTermIdx.map((k) => terms[k]),
      idf: Object.fromEntries(terms.map((t) => [t, +idf(t).toFixed(4)])),
      ranked: rows,
    });
  }

  const matchedSymbols = (rel: string): string[] => {
    const file = index.files.get(rel)!;
    if (file.lineCount < MATCHED_SYM_MIN_LINES) return [];
    const hits = file.symbols.filter((s) => {
      const nl = foldSep(s.name.toLowerCase());
      return discTermIdx.some((k) => nl.includes(flterms[k]));
    });
    if (hits.length === 0) return [];
    // drop a symbol if it strictly contains another matched symbol (keep the inner, specific one)
    const specific = hits.filter((s) =>
      !hits.some((o) => o !== s && o.startLine >= s.startLine && o.endLine <= s.endLine
        && (o.startLine > s.startLine || o.endLine < s.endLine)));
    // rank by rarity-weighted term match (Σ idf of distinct discriminating terms in the name), so the
    // most query-specific methods win the cap; tiebreak by line order for readability.
    const symScore = (s: { name: string }): number => {
      const nl = foldSep(s.name.toLowerCase());
      return discTermIdx.reduce((acc, k) => acc + (nl.includes(flterms[k]) ? idf(terms[k]) : 0), 0);
    };
    return specific
      .sort((a, b) => symScore(b) - symScore(a) || a.startLine - b.startLine)
      .slice(0, MATCHED_SYM_CAP)
      .sort((a, b) => a.startLine - b.startLine)
      .map((s) => `${s.name} [L${s.startLine}-${s.endLine}]`);
  };

  interface Evidence {
    text: string; disc: number;
    declares: string[]; inPath: string[];
    imports: Array<{ term: string; from: string }>; mentions: string[];
  }
  const evCache = new Map<string, Evidence>();
  const evidence = (rel: string): Evidence => {
    const cached = evCache.get(rel);
    if (cached) return cached;
    const file = index.files.get(rel)!;
    const fpathLow = foldSep(rel.toLowerCase());
    const matched = coverage.get(rel)!;
    const declares: string[] = [], inPath: string[] = [], mentions: string[] = [];
    const imports: Array<{ term: string; from: string }> = [];
    for (let k = 0; k < terms.length; k++) {
      const t = terms[k];
      if (!matched.has(t)) continue;
      if (foldedNames(file).some((n) => n.includes(flterms[k]))) { declares.push(t); continue; }
      if (fpathLow.includes(flterms[k])) { inPath.push(t); continue; }
      if (!rareSet.has(t)) continue; // common body-only term → noise, omit
      const tgt = importTargetFor(rel, t);
      if (tgt) imports.push({ term: t, from: tgt });
      else mentions.push(t);
    }
    const parts: string[] = [];
    if (declares.length) parts.push(`Defines ${declares.map(tick).join(', ')}.`);
    if (inPath.length) parts.push(`Named for ${inPath.map(tick).join(', ')} (in its path).`);
    for (const im of imports) parts.push(`Imports ${tick(im.term)} from ${im.from}.`);
    if (mentions.length) parts.push(`Mentions ${mentions.map(tick).join(', ')} in its body.`);
    const disc = declares.length + inPath.length + imports.length + mentions.length;
    const res: Evidence = { text: parts.join(' '), disc, declares, inPath, imports, mentions };
    evCache.set(rel, res);
    return res;
  };
  // Compact "Role:" line — the file's identity in query terms, strongest signal first, one line.
  const roleText = (rel: string): string => {
    const ev = evidence(rel);
    const segs: string[] = [];
    if (ev.declares.length) segs.push(`defines ${ev.declares.map(tick).join(', ')}`);
    if (ev.inPath.length) segs.push(`named for ${ev.inPath.map(tick).join(', ')}`);
    if (ev.imports.length) segs.push(`imports ${ev.imports.map((i) => tick(i.term)).join(', ')} (from ${base(ev.imports[0].from)})`);
    if (ev.mentions.length) segs.push(`mentions ${ev.mentions.map(tick).join(', ')}`);
    return segs.join('; ');
  };

  // Partition the listing. Vendored/minified bundles are dropped outright (never an answer); code
  // files lead with previews; stylesheets and prose/docs split into bare secondary lists so they can't
  // crowd or out-rank the source file. NOISE FLOOR: drop code files with no discriminating evidence.
  const droppedCount = ranked.filter(([rel]) => isVendorOrMinified(rel, index.files.get(rel)!)).length;
  const kept = ranked.filter(([rel]) => !isVendorOrMinified(rel, index.files.get(rel)!));
  const styleRanked = kept.filter(([rel]) => isStyle(rel));
  const docRanked = kept.filter(([rel]) => isDoc(rel));
  const codeRanked = kept.filter(([rel]) => !isDoc(rel) && !isStyle(rel) && evidence(rel).disc > 0);

  const lines: string[] = [];
  lines.push(`find: ${terms.join(' ')}  (${terms.length} terms, ${coverage.size} candidate files)`);
  if (rareTerms.length === 0) {
    lines.push(`  ⚠ no discriminating term — all of [${terms.join(', ')}] are common in this repo. Add a specific symbol, filename, or field name and re-run.`);
  }
  lines.push('');

  // Top files get an inline convergence preview; the rest list as bare paths (cheap landscape,
  // and `| head` truncation now drops whole tail files instead of cutting every file's evidence).
  const detailSet = (codeRanked.length > 0 ? codeRanked : docRanked).slice(0, DETAIL_TOP);
  const candidateList = codeRanked.slice(0, MAX_CANDIDATES_LISTED).map(([rel]) => rel);
  // blocks-only mode: recall's files (re-ranked, note anchors) may sit outside find's top list; relate them too
  if (opts.blocksFor) for (const rel of opts.blocksFor) if (coverage.has(rel) && !candidateList.includes(rel)) candidateList.push(rel);
  const candidateSet = new Set(candidateList);

  // Pass 1 — import co-citation among the listed candidates (precision relations).
  const relations = computeImportRelations(index, candidateList);
  const base = (rel: string): string => rel.split('/').pop() ?? rel;
  // Query-grounded "via" (A/B variant only): the connecting term = a DISCRIMINATING term the DEFINER
  // declares that the CONSUMER also matched — i.e. the rare query identifier that flows across the edge.
  // Filtered to discriminating terms (idf ≥ query median): a common connector like `graph`/`delete`
  // sits on every edge and is noise; the rare one (`LoadStaging`) is the meaning-making token. No reads.
  const discLower = new Set(discTermIdx.map((k) => lterms[k]));
  const viaTerms = (definer: string, other: string): string[] => {
    const decl = new Set(evidence(definer).declares.map((t) => t.toLowerCase()));
    if (decl.size === 0) return [];
    const out: string[] = [];
    for (const t of coverage.get(other) ?? []) {
      const tl = t.toLowerCase();
      if (decl.has(tl) && discLower.has(tl)) out.push(t);
    }
    return out.sort((a, b) => idf(b) - idf(a)).slice(0, 2);
  };
  // Render the relation line for a candidate, strongest signal first, capped. When `via`, annotate each
  // edge with the query term that connects the two files (the "consumed in X via blah" the agent asked for).
  const relText = (rel: string, via: boolean): string => {
    const r = relations.get(rel);
    if (!r) return '';
    const label = (other: string, definer: string, consumer: string): string => {
      if (!via) return tick(base(other));
      const vs = viaTerms(definer, consumer);
      return `${tick(base(other))}${vs.length ? ` (via ${vs.map(tick).join(', ')})` : ''}`;
    };
    const parts: string[] = [];
    if (r.consumedBy.length) parts.push(`used by ${r.consumedBy.slice(0, 3).map((d) => label(d, rel, d)).join(', ')}`);
    if (r.consumes.length) parts.push(`uses ${r.consumes.slice(0, 3).map((d) => label(d, d, rel)).join(', ')}`);
    if (r.siblings.length) parts.push(`near ${r.siblings.slice(0, 3).map((d) => tick(base(d))).join(', ')}`);
    return parts.join(' · ');
  };

  // Soft anchor: the connected set the agent should NAME, not just the file it opens. If ≥2 of the
  // top files relate to each other, say so up front — the recall losses were the agent answering from
  // one opened file and dropping the cluster it never read.
  const connected = detailSet.filter(([rel]) => {
    const r = relations.get(rel);
    return r && (r.consumedBy.length || r.consumes.length || r.siblings.length);
  }).length;

  lines.push('== matches (top files previewed; ranked by term coverage + definition/path match) ==');
  if (connected >= 2) {
    lines.push(
      "Several of these top files reference each other (see Wired: below) — they're likely one connected answer set; the connected files belong in your answer even if you don't open each one.",
    );
  }
  const noteMap = buildNoteMap(root, lterms);
  // blocks-only mode (prompt-time recall) renders a TRIMMED block: the injection lands on every first prompt, so it
  // keeps what orients (Summary, Wired, what the file defines, a few Read pointers) and drops term bookkeeping
  // (Role's imports/mentions) and long previews. `find` itself is unchanged.
  const compact = !!opts.blocksFor;
  const detailLines = (rel: string, ts: Set<string>): string[] => {
    const out: string[] = [];
    const file = index.files.get(rel)!;
    out.push(`▸ ${rel}   [${ts.size}/${terms.length}]`);
    const role = compact ? compactRole(roleText(rel)) : roleText(rel);
    if (role) out.push(`   Role:  ${role}`);
    const allSyms = matchedSymbols(rel);
    if (allSyms.length) out.push(`   Read:  ${compact ? compactRead(allSyms) : allSyms.join(', ')}`);
    const rt = relText(rel, via);
    if (rt) out.push(`   Wired: ${compact ? compactWired(rt) : rt}`);
    const noted = noteMap.get(rel);
    let noteSummarized = false;
    if (noted) {
      const nl = noteLine(root, rel, noted, lterms);
      if (nl.line) out.push(compact ? compactSummary(nl.line) : nl.line);
      noteSummarized = nl.summary;
    }
    // A summary-grade note replaces the convergence preview: the walls of
    // preview text exist to tell the agent what's inside the file, and a
    // past agent already wrote that answer down. Weak gists (symbol
    // inventory, alias, flow-step role) keep the preview — they don't
    // describe the file's content.
    if (noteSummarized) return out;
    const specToTarget = index.edges
      .filter((e) => e.from === rel)
      .map((e) => ({ spec: e.specifier, target: index.files.get(e.to)?.relativePath ?? e.to }));
    const preview = convergencePreview(file, terms, df, nFiles, specToTarget);
    if (compact) { out.push(...compactPreview(preview)); return out; }
    if (preview.length) out.push(...preview);
    else out.push('     (no discriminating line — terms appear scattered; open the file)');
    return out;
  };
  if (opts.blocksFor) {
    // Wired: relations are computed over find's own candidate list (above), so a block reads the same as in `find`
    return opts.blocksFor
      .filter((rel) => coverage.has(rel) && index.files.has(rel))
      .map((rel) => detailLines(rel, coverage.get(rel)!).join('\n'))
      .join('\n\n');
  }
  detailSet.forEach(([rel, ts]) => {
    lines.push('');
    lines.push(...detailLines(rel, ts));
  });

  const rest = codeRanked.slice(DETAIL_TOP, MAX_CANDIDATES_LISTED);
  if (rest.length > 0) {
    lines.push('');
    lines.push('-- more candidates (paths + what matched) --');
    for (const [rel, ts] of rest) {
      const role = roleText(rel);
      const rt = relText(rel, via);
      const tail = [role, rt].filter(Boolean).join(' · ');
      lines.push(`  [${ts.size}/${terms.length}] ${rel}${tail ? `  — ${tail}` : ''}`);
    }
  }
  if (codeRanked.length > MAX_CANDIDATES_LISTED) {
    lines.push(`  [+${codeRanked.length - MAX_CANDIDATES_LISTED} more lower-coverage code files]`);
  }
  if (droppedCount > 0) {
    lines.push(`  [${droppedCount} vendor/minified file${droppedCount === 1 ? '' : 's'} hidden]`);
  }

  // Pass 2 — shared-rare-token bridge (recall). For each previewed file, find files that
  // co-mention the same rare, identifier-shaped tokens but produce NO import edge — the
  // implicit-reference relations (migrations↔models, config-by-name, JS↔Python pairs) that the
  // import graph cannot see. Gated by deriveRelatedFiles: cross-dir only, import-edge dedup,
  // ≥2 shared tokens OR string-literal provenance, twin-merge, cap 3. Index-only, NO file reads.
  const bridgeExclude = new Set(candidateSet);
  for (const [rel] of detailSet) bridgeExclude.add(rel);
  // Query-relevance gate. A bridge survives only if a shared token relates to a query
  // stem. Without it, any file sharing an unrelated rare token with a big top match
  // (e.g. a migration that touches one of models.py's many unrelated fields) surfaces —
  // measured offline as 73% of related entries, all recurring noise (9075_external_oauth,
  // 0001_initial, …); the query-relevant gold (q19 javascript.htm via `term…`) survives.
  const qStems = new Set<string>();
  for (const t of terms) {
    const tl = t.toLowerCase();
    if (tl.length >= 4) qStems.add(tl);
    for (const part of tl.split(/[_\W]+/)) if (part.length >= 4) qStems.add(part);
  }
  const relatesToQuery = (toks: string[]): boolean =>
    qStems.size === 0 ||
    toks.some((tok) => {
      const tl = tok.toLowerCase();
      for (const s of qStems) if (tl.includes(s) || s.includes(tl)) return true;
      return false;
    });
  const bridged: Array<{ from: string; fileId: string; tokens: string[]; alsoFileIds?: string[] }> = [];
  const bridgedSeen = new Set<string>();
  for (const [rel] of detailSet) {
    const src = index.files.get(rel);
    if (!src?.contentTokens) continue;
    for (const rf of deriveRelatedFiles(rel, src.contentTokens, index, bridgeExclude)) {
      if (bridgedSeen.has(rf.fileId)) continue;
      if (!relatesToQuery(rf.tokens)) continue;
      bridgedSeen.add(rf.fileId);
      bridgeExclude.add(rf.fileId);
      bridged.push({ from: rel, fileId: rf.fileId, tokens: rf.tokens, alsoFileIds: rf.alsoFileIds });
    }
  }
  if (bridged.length > 0) {
    lines.push('');
    lines.push('-- related files (no import edge; share rare identifiers with a top match) --');
    for (const b of bridged.slice(0, 6)) {
      const also = b.alsoFileIds?.length ? ` (+${b.alsoFileIds.length} similar)` : '';
      lines.push(`  ${b.fileId}${also}   — shares ${b.tokens.slice(0, 3).map(tick).join(', ')} with ${base(b.from)}`);
    }
  }

  if (styleRanked.length > 0) {
    lines.push('');
    lines.push('-- stylesheets matching your terms (css/scss — not previewed) --');
    for (const [rel, ts] of styleRanked.slice(0, MAX_STYLE_CANDIDATES)) {
      lines.push(`  [${ts.size}/${terms.length}] ${rel}`);
    }
  }

  if (docRanked.length > 0) {
    lines.push('');
    lines.push('-- docs/notes mentioning your terms (prose, not definitions) --');
    for (const [rel, ts] of docRanked.slice(0, MAX_DOC_CANDIDATES)) {
      lines.push(`  [${ts.size}/${terms.length}] ${rel}`);
    }
  }

  lines.push('');
  lines.push('Previews show where your rarest terms converge (comments/docstrings filtered, ±1 context line). If the answer is not here, add a more discriminating term and re-run.');
  return lines.join('\n');
}







