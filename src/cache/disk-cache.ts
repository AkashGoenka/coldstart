/**
 * On-disk index cache. `index.db` (SQLite, src/cache/index-db.ts) is the ONLY store of the index: every save writes
 * it in one transaction (compare, don't track: rows are written only where they differ from what the db holds),
 * every reader and the keeper's paged load read it. Each save commits a new generation (`gen` in the db's meta).
 *
 *   index.db           the index: files (slim symbols, content tokens, build fields, fingerprints), adjacency,
 *                      postings, file edges, call edges. WAL; readers use short read transactions.
 *   meta.json          a small commit marker written AFTER the db commits: version + gen + gitHead + counts +
 *                      timestamp. Readiness polls (keeper.ts, status.ts) and the embedder daemon read it; the
 *                      index itself is never decoded from it.
 *   g<N>-sketches.jsonl  the embedder daemon's input, one per generation (this one and the previous are kept).
 *
 * Load profiles: 'find' and 'gs' read the db lazily (rows on demand, openLazyIndex); 'full' decodes it all; the
 * keeper's paged load (loadCachedIndexPaged) holds every file light and pages chunks in from the db.
 *
 * No TTL: cache validity = format version + git HEAD (checked by callers) + the keeper's live watcher. Time never
 * invalidates a correct index.
 */
import { readFile, writeFile, mkdir, readdir, rm, rename, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';

import type { CodebaseIndex, CacheMeta, IndexedFile, SymbolEdge, SymbolEdgeList } from '../types.js';
import {
  EMPTY_CORE, EMPTY_BUILD, encodeFile, decodeFile, decodeGraph, SYMBOL_EDGE_TYPES,
  type CoreFile, type BuildFile, type CoreEdge, type SymRef, type GraphSeg,
} from './codec.js';
import {
  IndexDbWriter, openIndexDbLazy, stampIndexDbHead, loadIndexDbGen, loadIndexDbPaged, readDbChunk, INDEX_DB,
  type SpillDb, type SymEdgeRows,
} from './index-db.js';
import { SymbolEdgeTable, splitRef, joinRef } from './symbol-edge-table.js';
import { CACHE_VERSION, coldstartHome } from '../constants.js';
import { sketchesJsonl } from '../embedder/sketch.js';
import {
  isLight, toLight, makeLight, LightSymbol, mergeLightInto, pagers, pagerOf, chunkFingerprint, type Pager,
} from './light.js';

// A FUNCTION, not a const: a module-level const captures the value at import
// time, so a COLDSTART_HOME set afterwards (tests) would be silently ignored.
const defaultCacheDir = (): string => join(coldstartHome(), 'indexes');
// Files per core/build chunk. Small, so an edit re-encodes and rewrites ~1 chunk, not the repo.
let FILES_CHUNK_SIZE = 512;
/** Tests only: a fixture of a dozen files needs a tiny chunk to exercise multi-chunk paging. */
export function setChunkSizeForTests(n: number): void { FILES_CHUNK_SIZE = n; }

export type LoadProfile = 'find' | 'gs' | 'full';

/** Compute a stable cache key for a root directory path. */
function cacheKey(rootDir: string): string {
  const abs = resolve(rootDir);
  const hash = createHash('sha256').update(abs).digest('hex').slice(0, 16);
  return `${basename(abs)}-${hash}`;
}

export function getCacheDir(rootDir: string, baseCacheDir?: string): string {
  const base = baseCacheDir ?? defaultCacheDir();
  return join(base, cacheKey(rootDir));
}

// ---------------------------------------------------------------------------
// Streamed build: spill
// ---------------------------------------------------------------------------

/** Write chunk `n` of a build in progress (its files, full, in table order) to the spill, in the cache's own
 *  core/build chunk format (it is read back once, minutes at most later). Counts that the link pass fills in later
 *  are stale in the spill; hydration takes every light field from memory (mergeLightInto).
 *  Synchronous on purpose: a chunk's objects alive across an await get promoted to V8's old space, which on a small
 *  repo grew the build's peak by tens of MB when the spill was gzip + async writes. */
export function spillChunk(spill: SpillDb, n: number, files: IndexedFile[]): void {
  const core: CoreFile[] = [];
  const build: BuildFile[] = [];
  for (const f of files) { const [c, b] = encodeFile(f); core.push(c); build.push(b); }
  spill.put(n, JSON.stringify(core), JSON.stringify(build));
}

/** Make `index` (every file light, in table order) a paged index over the spill, so a streamed save can page each
 *  chunk in. The chunk size must be the save's. */
export function pageOverSpill(index: CodebaseIndex, spill: SpillDb): void {
  const slots = [...index.files.keys()];
  const order = new Map<string, number>();
  slots.forEach((id, i) => order.set(id, i));
  pagers.set(index, {
    chunk: FILES_CHUNK_SIZE, slots, order, nextOrder: slots.length,
    ctIndex: new Map(), savedFp: [],
    read: (n) => Promise.resolve(spill.read(n)),
  });
}

export function spillChunkSize(): number { return FILES_CHUNK_SIZE; }

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

/** `index.symbolEdges` as the rows a save compares and writes, each encoded when the save reaches it. */
function symEdgeRows(edges: SymbolEdgeList, encode: (head: string, name: string | null) => SymRef): SymEdgeRows {
  if (edges instanceof SymbolEdgeTable) {
    return {
      length: edges.length,
      from: (i) => edges.encodeEnd(i, 'from', encode),
      at: (i) => [edges.encodeEnd(i, 'from', encode), edges.encodeEnd(i, 'to', encode), edges.typeAt(i), edges.lineAt(i)],
    };
  }
  const list = Array.isArray(edges) ? edges as SymbolEdge[] : [...edges];
  const ref = (r: string): SymRef => encode(...splitRef(r));
  return {
    length: list.length,
    from: (i) => ref(list[i].from),
    at: (i) => { const e = list[i]; return [ref(e.from), ref(e.to), SYMBOL_EDGE_TYPES.indexOf(e.type), e.line ?? 0]; },
  };
}

/** meta.json is the commit marker — its write must be atomic too. */
async function writeMetaAtomic(dir: string, meta: unknown): Promise<void> {
  const path = join(dir, 'meta.json');
  const tmp = path + '.tmp-meta';
  await writeFile(tmp, JSON.stringify(meta, null, 2));
  await rename(tmp, path);
}

/**
 * Refresh ONLY the gitHead/timestamp in meta.json — for the reconcile-fresh
 * case where HEAD moved but every indexed file is unchanged (e.g. committing
 * files the keeper already patched). Without this the stored head lags
 * forever and every reader pays the full HEAD-drift wait on every query.
 * The mtime bump doubles as the "cache advanced" signal those readers poll.
 */
export async function updateCachedGitHead(
  rootDir: string,
  gitHead: string,
  baseCacheDir?: string,
): Promise<void> {
  const dir = getCacheDir(rootDir, baseCacheDir);
  const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf-8')) as Record<string, unknown>;
  meta.gitHead = gitHead;
  meta.timestamp = Date.now();
  // index.db first (readers of it would otherwise keep the old head), then meta.json — the save's order
  if (existsSync(join(dir, INDEX_DB)) && !(await stampIndexDbHead(dir, meta.gen as number | undefined, gitHead, meta.timestamp as number))) {
    // both files keep the old head rather than disagree; the caller saves instead (a save stamps both)
    throw new Error('index.db head stamp did not commit');
  }
  await writeMetaAtomic(dir, meta);
}

/**
 * A cache saved before sketches existed (or by an older CLI) has no `g<N>-sketches.jsonl`, and a keeper that
 * loads it fresh never re-saves — so the embedder would never get sketches. Write them into the CURRENT
 * generation (tmp + rename; they are derived data, so this needs no new generation). Returns true if written.
 */
export async function ensureSketches(index: CodebaseIndex, baseCacheDir?: string): Promise<boolean> {
  const dir = getCacheDir(index.rootDir, baseCacheDir);
  let gen: number;
  try { gen = (JSON.parse(await readFile(join(dir, 'meta.json'), 'utf-8')) as { gen?: number }).gen ?? NaN; } catch { return false; }
  if (!Number.isFinite(gen)) return false;
  const path = join(dir, `g${gen}-sketches.jsonl`);
  try { await access(path); return false; } catch { /* missing → write */ }
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, sketchesJsonl(index));
  await rename(tmp, path);
  return true;
}

/** A streamed save (the keeper's build child, streamBuildAndSave in src/index.ts): the index is paged over its spill
 *  (spillChunks + pageOverSpill) and the build finishes each chunk while the save holds it. `onChunk` gets the
 *  chunk's files, full, in table order; `afterChunks` runs once every chunk is written, before the graph (edges,
 *  adjacency, postings) and the call edges are encoded (so it can finalize postings; symbol edges are complete). */
export interface SaveStream {
  onChunk(files: IndexedFile[]): void;
  afterChunks(): void;
}

export async function saveCachedIndex(
  index: CodebaseIndex,
  baseCacheDir?: string,
  stream?: SaveStream,
): Promise<void> {
  if (index.profile && index.profile !== 'full') {
    throw new Error(`refusing to save a partial index (profile=${index.profile}) — it would clobber the keeper's full cache`);
  }
  const dir = getCacheDir(index.rootDir, baseCacheDir);
  await mkdir(dir, { recursive: true });

  // Compare, don't track: every file's rows are encoded from memory and compared with what index.db holds (a sha1 per
  // file row, per edge run, per adjacency row); only what differs is written. Nothing records "what changed", so
  // nothing can miss a change: what is on disk is, by construction, what is in memory. One transaction: a reader
  // sees the previous generation or this one, never a mix. meta.json is written AFTER the commit.
  const idb = await IndexDbWriter.open(dir);
  const gen = (idb.storedGen ?? 0) + 1;
  try {
    // --- file table + per-file refs -----------------------------------------
    // A paged (keeper) index keeps every saved file in its slot: deleted files leave '' (see EMPTY_CORE), new
    // files are appended. Map order = slot order by construction (patch appends new ids to the Map; a re-added id
    // lands at the end of both). Anything else (a full build) is written compact.
    const pager = pagerOf(index);
    const paths: string[] = [];
    const refOf = new Map<string, number>();
    if (pager) {
      let last = -1;
      const append: string[] = [];
      for (const id of index.files.keys()) {
        const s = pager.order.get(id);
        if (s !== undefined && s < pager.slots.length && pager.slots[s] === id && s > last) {
          refOf.set(id, s);
          last = s;
        } else {
          append.push(id);
        }
      }
      for (let i = 0; i < pager.slots.length; i++) {
        const id = pager.slots[i];
        paths.push(id && refOf.get(id) === i ? id : '');
      }
      for (const id of append) { refOf.set(id, paths.length); paths.push(id); }
    } else {
      for (const id of index.files.keys()) {
        refOf.set(id, paths.length);
        paths.push(id);
      }
    }
    const chunkCount = Math.ceil(paths.length / FILES_CHUNK_SIZE);
    const dbRows = (start: number, end: number, core: CoreFile[], build: BuildFile[]): void => {
      const rows: Array<[number, string, CoreFile, BuildFile, IndexedFile]> = [];
      for (let i = start; i < end; i++) {
        if (paths[i]) rows.push([i, paths[i], core[i - start], build[i - start], index.files.get(paths[i])!]);
      }
      idb.files(rows);
    };

    // Paged: a chunk is re-encoded unless every file in it is light AND its light fingerprint equals the one
    // recorded when it was last written (then it is, by construction, what the db holds) AND the db still holds the
    // generation this index mirrors. A chunk that must be re-encoded but still holds light files is paged in first.
    // All paging happens BEFORE the encode below, which is synchronous, so the encoded rows are one consistent snapshot.
    const reuse = new Set<number>();
    const chunkFp: string[] = [];
    if (pager && !stream) {
      for (let n = 0; n < chunkCount; n++) {
        chunkFp[n] = chunkFingerprint(index, paths, n, FILES_CHUNK_SIZE);
        let anyLight = false, anyFull = false;
        for (let i = n * FILES_CHUNK_SIZE; i < Math.min((n + 1) * FILES_CHUNK_SIZE, paths.length); i++) {
          const f = paths[i] ? index.files.get(paths[i]) : undefined;
          if (!f) continue;
          if (isLight(f)) anyLight = true; else anyFull = true;
        }
        if (!anyFull && chunkFp[n] === pager.savedFp[n] && idb.inSync(pager.gen)) {
          reuse.add(n);
        } else if (anyLight) {
          await hydrateChunk(index, pager, n);
        }
      }
    }

    // The paging above awaited; the keeper serializes patches and saves (IndexManager.exclusive), so nothing can
    // have moved — but a reused chunk that DID move would silently stale the disk, so check it, synchronously.
    if (pager) {
      for (const n of reuse) {
        if (chunkFingerprint(index, paths, n, FILES_CHUNK_SIZE) !== chunkFp[n]) {
          throw new Error(`paged save: chunk ${n} changed while the save was paging — retry`);
        }
        for (let i = n * FILES_CHUNK_SIZE; i < Math.min((n + 1) * FILES_CHUNK_SIZE, paths.length); i++) {
          const f = paths[i] ? index.files.get(paths[i]) : undefined;
          if (f && !isLight(f)) throw new Error(`paged save: chunk ${n} changed while the save was paging — retry`);
        }
      }
    }

    // symbol name → index per file, for symbolEdge encoding
    const symIdx = new Map<string, Map<string, number>>();
    for (const [id, f] of index.files) {
      const m = new Map<string, number>();
      f.symbols.forEach((s, i) => { if (!m.has(s.name)) m.set(s.name, i); });
      symIdx.set(id, m);
    }

    // a path holding a '#' is the one file ref that arrives split in two
    const hashInPath = paths.some((p) => p.includes('#'));
    const encodeRefParts = (head: string, name: string | null): SymRef => {
      const fr = refOf.get(head);
      if (name === null) return fr ?? head;
      if (hashInPath) {
        const whole = refOf.get(joinRef(head, name));
        if (whole !== undefined) return whole;
      }
      const si = fr !== undefined ? symIdx.get(head)!.get(name) : undefined;
      return fr !== undefined && si !== undefined ? [fr, si] : joinRef(head, name); // unresolvable — keep verbatim
    };

    // --- file rows, chunk by chunk ---------------------------------------------
    const fps: Array<[number, number]> = [];
    const encoded: IndexedFile[] = []; // full files written by this save — the ones a paged save may drop to light
    for (let n = 0; n < chunkCount; n++) {
      const start = n * FILES_CHUNK_SIZE;
      if (reuse.has(n)) continue;
      if (pager) chunkFp[n] = chunkFingerprint(index, paths, n, FILES_CHUNK_SIZE);
      const core: CoreFile[] = [];
      const build: BuildFile[] = [];
      const end = Math.min(start + FILES_CHUNK_SIZE, paths.length);
      if (stream) {
        // Streamed build: page this chunk in, let the build finish it (call edges, postings), write it, drop it —
        // so only one chunk's heavy data is in memory at a time. The build child is the only writer (no keeper
        // patch can interleave), so awaiting inside the loop is safe here and nowhere else.
        if (pager) await hydrateChunk(index, pager, n);
        const full: IndexedFile[] = [];
        for (let i = start; i < end; i++) if (paths[i]) full.push(index.files.get(paths[i])!);
        stream.onChunk(full);
      }
      for (let i = start; i < end; i++) {
        if (!paths[i]) { core.push(EMPTY_CORE); build.push(EMPTY_BUILD); continue; }
        const f = index.files.get(paths[i])!;
        if (!stream) encoded.push(f);
        const [c, b] = encodeFile(f);
        core.push(c);
        build.push(b);
      }
      dbRows(start, end, core, build);
      // streamed: drop the chunk back to light now, so only one chunk's heavy data is alive at a time
      if (stream) for (let i = start; i < end; i++) if (paths[i]) index.files.set(paths[i], toLight(index.files.get(paths[i])!));
    }
    stream?.afterChunks();
    for (const id of paths) {
      const f = id ? index.files.get(id)! : undefined;
      fps.push(f ? [f.mtimeMs ?? 0, f.sizeBytes ?? 0] : [0, 0]);
    }

    // --- graph (find+gs) ------------------------------------------------------
    const adj = (m: Map<string, string[]>): number[][] => {
      const out: number[][] = paths.map(() => []);
      for (const [k, list] of m) {
        const r = refOf.get(k);
        if (r === undefined) continue;
        out[r] = list.map((t) => refOf.get(t)).filter((x): x is number => x !== undefined);
      }
      return out;
    };
    const postings: Record<string, number[]> = {};
    // Sorted: a paged patch updates postings in place, so their Map order differs from a full build's — nothing
    // reads that order (consumers only `get`), and sorting makes the stored blob identical either way.
    for (const tok of [...index.contentTokenPostings.keys()].sort()) {
      postings[tok] = index.contentTokenPostings.get(tok)!
        .map((t) => refOf.get(t)).filter((x): x is number => x !== undefined);
    }
    const keptEdges = index.edges.filter((e) => refOf.has(e.from) && refOf.has(e.to));
    const edges = keptEdges.map((e): CoreEdge => [refOf.get(e.from)!, refOf.get(e.to)!, e.type, e.specifier]);

    // --- callgraph (gs) -------------------------------------------------------
    const symEdges = symEdgeRows(index.symbolEdges, encodeRefParts);

    // Embedder daemon input (docs/embedder-daemon-design.md §2): `g<gen>-sketches.jsonl`, read by name, written
    // fresh every generation.
    await writeFile(join(dir, `g${gen}-sketches.jsonl`), sketchesJsonl(index));

    // index.db commits just before meta.json; its gen then names the generation meta.json is about to commit
    idb.finish({
      index, gen, paths, fps, edges,
      out: adj(index.outEdges), inn: adj(index.inEdges), postingsJson: JSON.stringify(postings), symEdges,
    });

    // meta.json last = the commit marker readiness polls watch
    const meta: CacheMeta & { version: string; gen: number } = {
      rootDir: index.rootDir,
      gitHead: index.gitHead,
      fileCount: index.files.size,
      timestamp: index.indexedAt,
      version: CACHE_VERSION,
      gen,
    };
    await writeMetaAtomic(dir, meta);
    cacheSource.set(index, { dir, gen });
    if (pager) settlePagerAfterSave(index, pager, dir, paths, refOf, gen, chunkFp, encoded);
  } catch (e) {
    idb.abort(); // roll back (a no-op once the db committed)
    throw e;
  }

  // Sweep AFTER the commit: drop sketches older than the previous generation, plus anything an older cache format
  // left behind (gz segments, fingerprints.json, tmp files).
  // keeper-state.json, repair.jsonl, kb-notes.json, cochange.json, index.db(-wal/-shm) and meta.json never match.
  const keep = new Set<string>([`g${gen}-sketches.jsonl`, `g${gen - 1}-sketches.jsonl`]);
  try {
    const existing = await readdir(dir);
    const toDelete = existing.filter((f) => {
      if (keep.has(f)) return false;
      const g = /^g(\d+)-/.exec(f);
      // A current-gen .tmp may be a concurrent ensureSketches; older ones are crashed writes.
      if (g) return !f.endsWith('.tmp') || Number(g[1]) < gen;
      return f === 'index.json' || f === 'graph.json' || f.startsWith('files-')
        || f.endsWith('.gz') || f.endsWith('.gz.tmp') || f.endsWith('.tmp-meta')
        || f === 'fingerprints.json';
    });
    await Promise.all(toDelete.map((f) => rm(join(dir, f), { force: true })));
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

/** Where an in-memory index lives on disk: its repo cache dir and the generation it was loaded from (or saved as).
 *  The Rust find ranker reads that same cache on its own; find compares generations so a ranking computed from a
 *  newer or older save than the loaded index is redone (src/server/find.ts rankFiles). A side table, not a field:
 *  CodebaseIndex is built in many places that have no cache. */
export const cacheSource = new WeakMap<CodebaseIndex, { dir: string; gen?: number }>();

/**
 * A lazy read-only index over index.db (one save's snapshot; rows read on demand), or null when there is no db of this
 * format. It holds a read transaction until `closeLazyIndex`: a long-lived reader opens one per call and closes it.
 */
export async function openLazyIndex(
  rootDir: string, baseCacheDir: string | undefined, profile: 'find' | 'gs', opts: { track?: boolean } = {},
): Promise<CodebaseIndex | null> {
  const dir = getCacheDir(rootDir, baseCacheDir);
  const lazy = await openIndexDbLazy(dir, profile, opts);
  if (!lazy) return null;
  cacheSource.set(lazy.index, { dir, gen: lazy.gen });
  return lazy.index;
}

export async function loadCachedIndex(
  rootDir: string,
  baseCacheDir?: string,
  profile: LoadProfile = 'full',
): Promise<CodebaseIndex | null> {
  const dir = getCacheDir(rootDir, baseCacheDir);
  // find/gs read index.db lazily (only the rows a page touches); 'full' decodes it all
  if (profile === 'find' || profile === 'gs') return openLazyIndex(rootDir, baseCacheDir, profile);
  const loaded = await loadIndexDbGen(dir);
  if (!loaded) return null;
  cacheSource.set(loaded.index, { dir, gen: loaded.gen });
  return loaded.index;
}

/**
 * The keeper's load (B2): every file LIGHT (src/cache/light.ts), index.db read `FILES_CHUNK_SIZE` slots at a time so
 * the heavy fields never sit in memory together. Saveable and patchable like a full index: a patch pages in the chunks
 * it touches (hydrateFiles), a save pages in any chunk it has to re-encode and drops everything back to light after.
 */
export async function loadCachedIndexPaged(
  rootDir: string,
  baseCacheDir?: string,
): Promise<CodebaseIndex | null> {
  const dir = getCacheDir(rootDir, baseCacheDir);
  const chunkSize = FILES_CHUNK_SIZE;
  const files = new Map<string, IndexedFile>();
  const ctIndex: Pager['ctIndex'] = new Map();
  const symbolEdges = new SymbolEdgeTable();
  const snap = await loadIndexDbPaged(dir, chunkSize, (n, core, build, fps, paths, root) => {
    for (let j = 0; j < core.length; j++) {
      const idx = n * chunkSize + j;
      const rel = paths[idx];
      if (!rel) continue;
      const [language, lineCount, tokenEstimate, importedByCount, transitiveImportedByCount, flags, slim, contentTokens] = core[j];
      const b = build[j];
      const isBarrel = (flags & 1) !== 0, isTestFile = (flags & 2) !== 0;
      // = ctEligible on the decoded file (buildContentTokenPostings' eligibility)
      if (!isTestFile && !isBarrel && contentTokens !== 0) {
        for (const t of Object.keys(contentTokens)) {
          const held = ctIndex.get(t);
          if (held === undefined) ctIndex.set(t, rel);
          else if (typeof held === 'string') ctIndex.set(t, [held, rel]);
          else held.push(rel);
        }
      }
      const fp = fps[j];
      files.set(rel, makeLight({
        id: rel, path: root + sep + rel, relativePath: rel, language,
        exports: b.e, hasDefaultExport: (flags & 4) !== 0, hash: b.h,
        lineCount, tokenEstimate, importedByCount, transitiveImportedByCount, isBarrel, isTestFile,
        reexportRatio: b.rr, packageName: b.pn,
        ...(fp?.[0] ? { mtimeMs: fp[0], sizeBytes: fp[1] } : {}),
        ...(b.x ?? {}),
      }, slim.map((s) => new LightSymbol(rel, s[0], s[1], s[2]))));
    }
  }, ([from, to, type, line], paths) => {
    const split = (ref: SymRef): [string, string | null] => {
      if (typeof ref === 'string') return splitRef(ref);
      const path = paths[typeof ref === 'number' ? ref : ref[0]];
      const name = typeof ref === 'number' ? null : files.get(path)!.symbols[ref[1]].name;
      return path.includes('#') ? splitRef(joinRef(path, name)) : [path, name];
    };
    const [fh, fn] = split(from), [th, tn] = split(to);
    symbolEdges.add(fh, fn, th, tn, type, line);
  });
  if (!snap) return null;
  // push() leaves spare capacity in every list; these live as long as the keeper
  for (const [t, held] of ctIndex) if (typeof held !== 'string') ctIndex.set(t, held.slice());
  const { paths } = snap;
  const order = new Map<string, number>();
  paths.forEach((p, i) => { if (p) order.set(p, i); });
  const loaded: CodebaseIndex = {
    rootDir: snap.rootDir,
    indexedAt: snap.timestamp,
    gitHead: snap.gitHead as string,
    files,
    ...decodeGraph(paths, snap.graph),
    symbolEdges,
  };
  const chunkCount = Math.ceil(paths.length / chunkSize);
  const savedFp = Array.from({ length: chunkCount }, (_v, n) => chunkFingerprint(loaded, paths, n, chunkSize));
  pagers.set(loaded, {
    chunk: chunkSize, slots: paths, order, nextOrder: paths.length, ctIndex, savedFp, gen: snap.gen,
    read: dbChunkReader(dir, snap.gen, chunkSize),
  });
  cacheSource.set(loaded, { dir, gen: snap.gen });
  return loaded;
}

/** Hydration source of a paged index: chunk `n` of index.db, refused if the db has moved past generation `gen`. */
function dbChunkReader(dir: string, gen: number, chunk: number): Pager['read'] {
  return (n) => readDbChunk(dir, gen, n * chunk, (n + 1) * chunk);
}

/** Page chunk `n` (as last loaded/saved) back to full files. Files already full are left alone. */
async function hydrateChunk(index: CodebaseIndex, pager: Pager, n: number): Promise<void> {
  const { core, build } = await pager.read(n);
  for (let j = 0; j < core.length; j++) {
    const id = pager.slots[n * pager.chunk + j];
    const f = id ? index.files.get(id) : undefined;
    if (!f || !isLight(f)) continue;
    index.files.set(id, mergeLightInto(decodeFile(id, index.rootDir, core[j], build[j], undefined), f));
  }
}

/** Page in the files a patch is about to strip or replace. No-op for a non-paged index or already-full files. */
export async function hydrateFiles(index: CodebaseIndex, ids: Iterable<string>): Promise<void> {
  const pager = pagerOf(index);
  if (!pager) return;
  const chunks = new Set<number>();
  for (const id of ids) {
    const f = index.files.get(id);
    const slot = pager.order.get(id);
    if (!f || !isLight(f) || slot === undefined || slot >= pager.slots.length) continue;
    chunks.add(Math.floor(slot / pager.chunk));
  }
  for (const n of chunks) await hydrateChunk(index, pager, n);
}

/** After a paged save commits: the written table becomes the slot layout, and every file this save encoded (and
 *  that is still the live object) drops back to light. */
function settlePagerAfterSave(
  index: CodebaseIndex, pager: Pager, dir: string, paths: string[], refOf: Map<string, number>,
  gen: number, chunkFp: string[], encoded: IndexedFile[],
): void {
  for (const f of encoded) {
    if (index.files.get(f.id) === f && !isLight(f)) index.files.set(f.id, toLight(f));
  }
  pager.slots = paths;
  pager.gen = gen;
  pager.read = dbChunkReader(dir, gen, FILES_CHUNK_SIZE);
  pager.savedFp = chunkFp;
  pager.chunk = FILES_CHUNK_SIZE;
  const order = new Map<string, number>();
  let next = paths.length;
  for (const id of index.files.keys()) {
    const r = refOf.get(id);
    order.set(id, r !== undefined && paths[r] === id ? r : next++);
  }
  pager.order = order;
  pager.nextOrder = next;
}
