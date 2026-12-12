/**
 * On-disk index cache, format v20 — consumer-scoped gzipped segments behind a
 * manifest (v19 added the manifest + compare-don't-track saves; v20 added
 * empty '' slots for files a paged keeper deleted and dropped the dead
 * domainMap/tokenDocFreq + buildmeta segment).
 *
 * The old format stored one giant JSON blob (132MB on a 16k-file repo) that
 * every reader parsed in full (~900ms) even though `find` needs a fraction of
 * it. v18 splits the index by CONSUMER and interns every file path once:
 *
 *   meta.json          version + gitHead + counts + gen + chunk size + the
 *                      MANIFEST (`segments`: name → {file, sha1 of content}).
 *                      Written LAST (commit marker). Every reader (TS loader,
 *                      Rust ranker) resolves segment files through it; an
 *                      unchanged segment keeps pointing at the file an older
 *                      generation wrote (see saveCachedIndex).
 *   table.json.gz      fileTable: relativePaths[]. Everything else refers to a
 *                      file by its integer index in this table ("fileRef").
 *   core-<n>.json.gz   find+gs: slim per-file tuples (language, line counts,
 *                      import counts, flags, slim symbols WITHOUT calls[],
 *                      contentTokens), chunked FILES_CHUNK_SIZE (512) files per segment.
 *   graph.json.gz      find+gs: file edges, out/in adjacency, contentToken
 *                      postings — all int-ref encoded, SERIALIZED (no longer
 *                      rebuilt on every load).
 *   callgraph.json.gz  gs only: symbolEdges, int-ref encoded.
 *   build-<n>.json.gz  keeper only: exports, raw imports, hash,
 *                      per-symbol calls[], resolver fields — the data needed
 *                      to PATCH the index, never to query it.
 *   fingerprints.json  per-file [mtimeMs, size] aligned to fileTable — the
 *                      stat-walk reconcile backstop.
 *
 * Load profiles: 'find' (table+core+graph) · 'gs' (+callgraph) · 'full'
 * (+build+fingerprints). A partial load fills the untouched fields with
 * empties and stamps index.profile; saveCachedIndex refuses to persist a
 * partial index so a reader can never clobber the keeper's full cache.
 *
 * No TTL: cache validity = format version + git HEAD (checked by callers) +
 * the keeper's live watcher. Time never invalidates a correct index.
 */
import { readFile, writeFile, mkdir, readdir, rm, rename, access } from 'node:fs/promises';
import { join, resolve, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';

import { gzip as gzipCb, gunzip as gunzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import type {
  CodebaseIndex, CacheMeta, IndexedFile, SymbolNode, Edge, SymbolEdge,
  Language, SymbolKind, EdgeType, SymbolEdgeType, CallSite,
} from '../types.js';
import { CACHE_VERSION, coldstartHome } from '../constants.js';
import { sketchesJsonl } from '../embedder/sketch.js';
import {
  isLight, toLight, makeLight, LightSymbol, mergeLightInto, pagers, pagerOf, chunkFingerprint, type Pager,
} from './light.js';

const gzip = promisify(gzipCb);
const gunzip = promisify(gunzipCb);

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
// Serialized shapes (tuples keep both bytes and parse time down)
// ---------------------------------------------------------------------------

// [name, kind, startLine, endLine, exported(0|1), extendsName|0, implementsNames|0]
type SlimSymbol = [string, SymbolKind, number, number, number, string | 0, string[] | 0];
// [language, lineCount, tokenEstimate, importedByCount, transitiveImportedByCount,
//  flags(1=barrel|2=test|4=hasDefaultExport), symbols, contentTokens|0]
type CoreFile = [Language, number, number, number, number, number, SlimSymbol[], Record<string, number> | 0];
// [fromRef, toRef, edgeType, specifier]
type CoreEdge = [number, number, EdgeType, string];
// symbol ref: fileRef (a file endpoint) | [fileRef, symbolIndex] | raw string fallback
type SymRef = number | [number, number] | string;
type SlimSymbolEdge = [SymRef, SymRef, number, number]; // [from, to, typeIdx, line(0=unknown)]
// [calls [name,line][], annotations|0] per symbol, aligned to the core symbols array
type BuildSymbol = [Array<[string, number]>, string[] | 0];
interface BuildFile {
  e: string[];                            // exports
  i: string[];                            // imports
  h: string;                              // hash
  s: BuildSymbol[];                       // per-symbol build data
  rr?: number;                            // reexportRatio
  pn?: string;                            // packageName
  x?: Record<string, unknown>;            // resolver-specific optional fields
}

const SYMBOL_EDGE_TYPES: SymbolEdgeType[] = ['calls', 'extends', 'implements', 'exports'];
const RESOLVER_FIELDS = [
  'constantReferences', 'partialDeclarations', 'eloquentRelations',
  'containerResolutions', 'djangoConventionRefs', 'submoduleImportCandidates',
  'cppDeclarations',
] as const;

// A deleted file's slot in a paged save (v20): '' in the table, these in its core/build chunk and [0,0] in
// fingerprints. Every reader skips a slot whose path is ''. Slots are only compacted by a save of a non-paged
// index (a full build), so a delete in the keeper re-encodes one chunk instead of renumbering the whole table.
const EMPTY_CORE: CoreFile = ['markdown', 0, 0, 0, 0, 0, [], 0];
const EMPTY_BUILD: BuildFile = { e: [], i: [], h: '', s: [] };

/** One file's core tuple and build entry, as every save and the streamed build's spill write them. */
function encodeFile(f: IndexedFile): [CoreFile, BuildFile] {
  const flags = (f.isBarrel ? 1 : 0) | (f.isTestFile ? 2 : 0) | (f.hasDefaultExport ? 4 : 0);
  const core: CoreFile = [
    f.language, f.lineCount, f.tokenEstimate, f.importedByCount, f.transitiveImportedByCount,
    flags,
    f.symbols.map((s): SlimSymbol => [
      s.name, s.kind, s.startLine, s.endLine, s.isExported ? 1 : 0,
      s.extendsName ?? 0, s.implementsNames.length ? s.implementsNames : 0,
    ]),
    f.contentTokens ?? 0,
  ];
  const extras: Record<string, unknown> = {};
  for (const k of RESOLVER_FIELDS) if (f[k] !== undefined) extras[k] = f[k];
  const build: BuildFile = {
    e: f.exports, i: f.imports, h: f.hash,
    s: f.symbols.map((s): BuildSymbol => [
      s.calls.map((c): [string, number] => [c.name, c.line]),
      s.annotations?.length ? s.annotations : 0,
    ]),
    ...(f.reexportRatio !== undefined ? { rr: f.reexportRatio } : {}),
    ...(f.packageName !== undefined ? { pn: f.packageName } : {}),
    ...(Object.keys(extras).length ? { x: extras } : {}),
  };
  return [core, build];
}

// ---------------------------------------------------------------------------
// Streamed build: spill
// ---------------------------------------------------------------------------

/** Write chunk `n` of a build in progress (its files, full, in table order) to the spill dir, in the cache's own
 *  core/build chunk format, gzip level 1 (it is read back once, minutes at most later). Counts that the link pass
 *  fills in later are stale in the spill; hydration takes every light field from memory (mergeLightInto). */
export function spillChunk(spillDir: string, n: number, files: IndexedFile[]): Promise<void> {
  // NOT async, on purpose: everything is serialized synchronously and only the two buffers cross the await (in
  // writeSpill). An async function keeps its locals (the files, the encoded tuples) alive while it waits on gzip
  // and the disk; objects alive across that wait get promoted to V8's old space, which on a small repo grew the
  // build's peak by tens of MB.
  const core: CoreFile[] = [];
  const build: BuildFile[] = [];
  for (const f of files) { const [c, b] = encodeFile(f); core.push(c); build.push(b); }
  return writeSpill(spillDir, n, Buffer.from(JSON.stringify(core)), Buffer.from(JSON.stringify(build)));
}

async function writeSpill(spillDir: string, n: number, coreRaw: Buffer, buildRaw: Buffer): Promise<void> {
  const [coreGz, buildGz] = await Promise.all([gzip(coreRaw, { level: 1 }), gzip(buildRaw, { level: 1 })]);
  await Promise.all([
    writeFile(join(spillDir, `core-${n}.json.gz`), coreGz),
    writeFile(join(spillDir, `build-${n}.json.gz`), buildGz),
  ]);
}

/** Make `index` (every file light, in table order) a paged index over the spill, so a streamed save can page each
 *  chunk in. The chunk size must be the save's. */
export function pageOverSpill(index: CodebaseIndex, spillDir: string): void {
  const slots = [...index.files.keys()];
  const chunkCount = Math.ceil(slots.length / FILES_CHUNK_SIZE);
  const manifest: Manifest = {};
  for (let n = 0; n < chunkCount; n++) {
    manifest[`core-${n}.json.gz`] = { file: `core-${n}.json.gz`, h: '' };
    manifest[`build-${n}.json.gz`] = { file: `build-${n}.json.gz`, h: '' };
  }
  const order = new Map<string, number>();
  slots.forEach((id, i) => order.set(id, i));
  pagers.set(index, {
    dir: spillDir, chunk: FILES_CHUNK_SIZE, slots, order, nextOrder: slots.length,
    ctIndex: new Map(), savedFp: [], manifest,
  });
}

export function spillChunkSize(): number { return FILES_CHUNK_SIZE; }

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

/** meta.json `segments`: logical segment name → the file holding it + the sha1 of its uncompressed content. */
type Manifest = Record<string, { file: string; h: string }>;

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function readGz<T>(path: string): Promise<T> {
  const buf = await gunzip(await readFile(path));
  return JSON.parse(buf.toString('utf8')) as T;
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
 *  chunk's files, full, in table order; `afterChunks` runs once every chunk is written, before the graph and
 *  callgraph segments are encoded (so it can finalize postings; symbol edges are complete by then). */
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

  // Generations: a segment file is NEVER overwritten in place. Each save
  // commits a new generation by writing meta.json LAST; meta.json is the
  // manifest that names the file holding every segment of that generation.
  //
  // Compare, don't track: every segment is encoded from memory on every save
  // and its content hash compared with the previous manifest's entry. Equal →
  // the new manifest points at the existing file (possibly written by an older
  // generation); different → a fresh `g<N>-<name>` file is written. Nothing
  // records "what changed", so nothing can miss a change: what is on disk is,
  // by construction, what is in memory. Gzip and the disk write are the
  // expensive part of a save, and they only happen for segments that differ.
  //
  // The sweep keeps every file the new OR the previous manifest names, so a
  // reader that read the previous meta.json moments ago still finds all of it
  // (a save racing a load can never serve a mixed-generation index).
  let gen = 1;
  let prevSegs: Manifest = {};
  try {
    const old = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf-8')) as { gen?: number; version?: string; segments?: Manifest };
    if (typeof old.gen === 'number' && Number.isFinite(old.gen)) gen = old.gen + 1;
    // Reuse only files written by this exact format.
    if (old.version === CACHE_VERSION && old.segments) prevSegs = old.segments;
  } catch { /* no prior cache */ }
  const segs: Manifest = {};
  // put serializes synchronously and only the bytes cross the awaits in putRaw (see spillChunk: an async
  // function's locals stay alive, and get promoted, while it waits on gzip and the disk).
  const put = (name: string, data: unknown, gz: boolean): Promise<void> =>
    putRaw(name, Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)), gz);
  const putRaw = async (name: string, raw: Buffer, gz: boolean): Promise<void> => {
    const h = createHash('sha1').update(raw).digest('base64url');
    const prev = prevSegs[name];
    if (prev && prev.h === h && await exists(join(dir, prev.file))) { segs[name] = prev; return; }
    const file = `g${gen}-${name}`;
    const path = join(dir, file);
    // temp + rename: a reader never sees a half-written segment
    await writeFile(path + '.tmp', gz ? await gzip(raw) : raw);
    await rename(path + '.tmp', path);
    segs[name] = { file, h };
  };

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

  // Paged: a chunk is re-encoded unless every file in it is light AND its light fingerprint equals the one
  // recorded when it was last written (then it is, by construction, what is on disk). A chunk that must be
  // re-encoded but still holds light files is paged in first. All paging happens BEFORE the encode below, which
  // is synchronous, so the encoded segments are one consistent snapshot.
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
      const core = prevSegs[`core-${n}.json.gz`], build = prevSegs[`build-${n}.json.gz`];
      if (!anyFull && chunkFp[n] === pager.savedFp[n] && core && build
        && await exists(join(dir, core.file)) && await exists(join(dir, build.file))) {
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

  const encodeSymRef = (ref: string): SymRef => {
    const fileRef = refOf.get(ref);
    if (fileRef !== undefined) return fileRef;
    const hash = ref.indexOf('#');
    if (hash > 0) {
      const fr = refOf.get(ref.slice(0, hash));
      const si = fr !== undefined ? symIdx.get(ref.slice(0, hash))!.get(ref.slice(hash + 1)) : undefined;
      if (fr !== undefined && si !== undefined) return [fr, si];
    }
    return ref; // unresolvable — keep verbatim
  };

  // --- core + build chunks (aligned to the file table) ---------------------
  const writes: Promise<void>[] = [];
  const fps: Array<[number, number]> = [];
  const encoded: IndexedFile[] = []; // full files written by this save — the ones a paged save may drop to light
  for (let n = 0; n < chunkCount; n++) {
    const start = n * FILES_CHUNK_SIZE;
    if (reuse.has(n)) {
      segs[`core-${n}.json.gz`] = prevSegs[`core-${n}.json.gz`];
      segs[`build-${n}.json.gz`] = prevSegs[`build-${n}.json.gz`];
      continue;
    }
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
    if (stream) {
      // Serialize (inside put, synchronously), drop the chunk back to light, THEN wait on gzip and the disk: nothing
      // of this chunk but its bytes is alive across the await.
      const written = Promise.all([put(`core-${n}.json.gz`, core, true), put(`build-${n}.json.gz`, build, true)]);
      core.length = 0;
      build.length = 0;
      for (let i = start; i < end; i++) if (paths[i]) index.files.set(paths[i], toLight(index.files.get(paths[i])!));
      await written;
    } else {
      writes.push(put(`core-${n}.json.gz`, core, true));
      writes.push(put(`build-${n}.json.gz`, build, true));
    }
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
  // reads that order (consumers only `get`), and sorting makes the segment identical either way.
  for (const tok of [...index.contentTokenPostings.keys()].sort()) {
    postings[tok] = index.contentTokenPostings.get(tok)!
      .map((t) => refOf.get(t)).filter((x): x is number => x !== undefined);
  }
  writes.push(put('graph.json.gz', {
    edges: index.edges
      .filter((e) => refOf.has(e.from) && refOf.has(e.to))
      .map((e): CoreEdge => [refOf.get(e.from)!, refOf.get(e.to)!, e.type, e.specifier]),
    out: adj(index.outEdges),
    in: adj(index.inEdges),
    postings,
  }, true));

  // --- callgraph (gs) -------------------------------------------------------
  writes.push(put('callgraph.json.gz', {
    symbolEdges: index.symbolEdges.map((e): SlimSymbolEdge => [
      encodeSymRef(e.from), encodeSymRef(e.to),
      SYMBOL_EDGE_TYPES.indexOf(e.type), e.line ?? 0,
    ]),
  }, true));

  // --- keeper-only leftovers + table + fingerprints -------------------------
  writes.push(put('table.json.gz', { paths }, true));
  // Plain JSON (no gzip CRC to catch a damaged file) — the loader checks it against the manifest hash.
  writes.push(put('fingerprints.json', fps, false));
  // Embedder daemon input (docs/embedder-daemon-design.md §2). NOT in the manifest: the daemon reads
  // `g<gen>-sketches.jsonl` by name, so it is written fresh every generation.
  writes.push(writeFile(join(dir, `g${gen}-sketches.jsonl`), sketchesJsonl(index)));

  await Promise.all(writes);

  // meta last = commit marker
  const meta: CacheMeta & { version: string; gen: number; chunk: number; segments: Manifest } = {
    rootDir: index.rootDir,
    gitHead: index.gitHead,
    fileCount: index.files.size,
    timestamp: index.indexedAt,
    version: CACHE_VERSION,
    gen,
    chunk: FILES_CHUNK_SIZE,
    segments: segs,
  };
  await writeMetaAtomic(dir, meta);
  cacheSource.set(index, { dir, gen });
  if (pager) settlePagerAfterSave(index, pager, dir, paths, refOf, segs, chunkFp, encoded);

  // Sweep AFTER the commit: drop every generation file that neither this
  // manifest nor the previous one names (sketches: this gen and the previous),
  // plus any pre-generation / legacy-format files. keeper-state.json,
  // repair.jsonl, kb-notes.json and meta.json never match.
  const keep = new Set<string>([
    ...Object.values(segs).map((s) => s.file),
    ...Object.values(prevSegs).map((s) => s.file),
    `g${gen}-sketches.jsonl`, `g${gen - 1}-sketches.jsonl`,
  ]);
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

type CacheMetaFile = CacheMeta & { version?: string; gen?: number; chunk?: number; segments?: Manifest };
interface GraphSeg { edges: CoreEdge[]; out: number[][]; in: number[][]; postings: Record<string, number[]> }

async function readMeta(dir: string): Promise<CacheMetaFile | null> {
  try {
    return JSON.parse(await readFile(join(dir, 'meta.json'), 'utf-8')) as CacheMetaFile;
  } catch {
    return null;
  }
}

/** Plain JSON has no gzip CRC: check fingerprints.json against the manifest so a damaged file reads as a miss. */
async function readFingerprints(path: string, h: string): Promise<Array<[number, number]>> {
  const raw = await readFile(path);
  if (createHash('sha1').update(raw).digest('base64url') !== h) throw new Error('fingerprints.json does not match the manifest');
  return JSON.parse(raw.toString('utf8')) as Array<[number, number]>;
}

/** One file from its core tuple (+ build entry for the keeper, + fingerprint). */
function decodeFile(
  rel: string, rootAbs: string, c: CoreFile, b: BuildFile | undefined, fp: [number, number] | undefined,
): IndexedFile {
  const [language, lineCount, tokenEstimate, importedByCount, transitiveImportedByCount, flags, slimSymbols, contentTokens] = c;
  const symbols: SymbolNode[] = slimSymbols.map((s, si) => ({
    id: `${rel}#${s[0]}`,
    name: s[0], kind: s[1], startLine: s[2], endLine: s[3],
    isExported: s[4] === 1,
    calls: b ? b.s[si][0].map(([name, line]): CallSite => ({ name, line })) : [],
    ...(s[5] !== 0 ? { extendsName: s[5] } : {}),
    implementsNames: s[6] === 0 ? [] : s[6],
    ...(b && b.s[si][1] !== 0 ? { annotations: b.s[si][1] as string[] } : {}),
  }));
  const file: IndexedFile = {
    id: rel,
    path: rootAbs + sep + rel,
    relativePath: rel,
    language,
    exports: b ? b.e : [],
    hasDefaultExport: (flags & 4) !== 0,
    imports: b ? b.i : [],
    hash: b ? b.h : '',
    lineCount, tokenEstimate, importedByCount, transitiveImportedByCount,
    isBarrel: (flags & 1) !== 0,
    isTestFile: (flags & 2) !== 0,
    symbols,
    ...(b?.rr !== undefined ? { reexportRatio: b.rr } : {}),
    ...(b?.pn !== undefined ? { packageName: b.pn } : {}),
    ...(contentTokens !== 0 ? { contentTokens } : {}),
    ...(fp?.[0] ? { mtimeMs: fp[0], sizeBytes: fp[1] } : {}),
  };
  if (b?.x) Object.assign(file, b.x);
  return file;
}

/** The graph segment's maps, by path. Slots holding '' (deleted files) are never referenced. */
function decodeGraph(paths: string[], graph: GraphSeg): Pick<CodebaseIndex, 'edges' | 'outEdges' | 'inEdges' | 'contentTokenPostings'> {
  const outEdges = new Map<string, string[]>();
  const inEdges = new Map<string, string[]>();
  graph.out.forEach((list, r) => { if (list.length) outEdges.set(paths[r], list.map((t) => paths[t])); });
  graph.in.forEach((list, r) => { if (list.length) inEdges.set(paths[r], list.map((t) => paths[t])); });
  const edges: Edge[] = graph.edges.map(([f, t, type, specifier]) => ({
    from: paths[f], to: paths[t], type, specifier,
  }));
  const contentTokenPostings = new Map<string, string[]>();
  for (const [tok, refs] of Object.entries(graph.postings)) {
    contentTokenPostings.set(tok, refs.map((r) => paths[r]));
  }
  return { edges, outEdges, inEdges, contentTokenPostings };
}

/** symbolEdges by path. A symbol endpoint's id string is shared across every edge naming it (one string per
 *  symbol, not one per edge end: ~216k edges on JMRI). */
function decodeSymbolEdges(paths: string[], files: Map<string, IndexedFile>, raw: SlimSymbolEdge[]): SymbolEdge[] {
  const ids: Array<Array<string | undefined> | undefined> = [];
  const decodeSymRef = (ref: SymRef): string => {
    if (typeof ref === 'number') return paths[ref];
    if (typeof ref === 'string') return ref;
    const [fr, si] = ref;
    const row = ids[fr] ?? (ids[fr] = []);
    return row[si] ?? (row[si] = `${paths[fr]}#${files.get(paths[fr])!.symbols[si].name}`);
  };
  return raw.map(([f, t, ty, line]) => ({
    from: decodeSymRef(f), to: decodeSymRef(t),
    type: SYMBOL_EDGE_TYPES[ty],
    ...(line !== 0 ? { line } : {}),
  }));
}

export async function loadCachedIndex(
  rootDir: string,
  baseCacheDir?: string,
  profile: LoadProfile = 'full',
): Promise<CodebaseIndex | null> {
  const dir = getCacheDir(rootDir, baseCacheDir);

  const meta = await readMeta(dir);
  if (!meta || meta.version !== CACHE_VERSION) return null;
  const segments = meta.segments;
  const chunkSize = meta.chunk;
  if (!segments || !chunkSize) return null;
  // The manifest names each segment's file; a name it lacks is a corrupt cache → throw → null below.
  const seg = (name: string): string => {
    const s = segments[name];
    if (!s) throw new Error(`manifest has no ${name}`);
    return join(dir, s.file);
  };

  try {
    const { paths } = await readGz<{ paths: string[] }>(seg('table.json.gz'));
    const chunkCount = Math.ceil(paths.length / chunkSize);

    // Kick off every segment read for this profile concurrently.
    const coreP = Promise.all(Array.from({ length: chunkCount }, (_v, n) =>
      readGz<CoreFile[]>(seg(`core-${n}.json.gz`))));
    const graphP = readGz<GraphSeg>(seg('graph.json.gz'));
    const callgraphP = profile !== 'find'
      ? readGz<{ symbolEdges: SlimSymbolEdge[] }>(seg('callgraph.json.gz'))
      : null;
    const buildP = profile === 'full'
      ? Promise.all(Array.from({ length: chunkCount }, (_v, n) =>
          readGz<BuildFile[]>(seg(`build-${n}.json.gz`))))
      : null;
    const fpP = profile === 'full'
      ? readFingerprints(seg('fingerprints.json'), segments['fingerprints.json'].h)
      : null;

    const [coreChunks, graph, callgraph, buildChunks, fps] = await Promise.all([
      coreP, graphP, callgraphP, buildP, fpP,
    ]);

    const files = new Map<string, IndexedFile>();
    for (let n = 0; n < chunkCount; n++) {
      const core = coreChunks[n];
      const build = buildChunks?.[n];
      for (let j = 0; j < core.length; j++) {
        const idx = n * chunkSize + j;
        const rel = paths[idx];
        if (!rel) continue; // a deleted file's slot (paged save)
        files.set(rel, decodeFile(rel, meta.rootDir, core[j], build?.[j], fps?.[idx]));
      }
    }

    const loaded: CodebaseIndex = {
      rootDir: meta.rootDir,
      indexedAt: meta.timestamp,
      gitHead: meta.gitHead,
      files,
      ...decodeGraph(paths, graph),
      symbolEdges: decodeSymbolEdges(paths, files, callgraph?.symbolEdges ?? []),
      ...(profile !== 'full' ? { profile } : {}),
    };
    cacheSource.set(loaded, { dir, gen: meta.gen });
    return loaded;
  } catch {
    return null; // missing/corrupt segment — caller rebuilds
  }
}

/**
 * The keeper's load (B2): every file LIGHT (src/cache/light.ts), chunks read one at a time so the heavy fields
 * never sit in memory together. Saveable and patchable like a full index: a patch pages in the chunks it touches
 * (hydrateFiles), a save pages in any chunk it has to re-encode and drops everything back to light afterwards.
 */
export async function loadCachedIndexPaged(
  rootDir: string,
  baseCacheDir?: string,
): Promise<CodebaseIndex | null> {
  const dir = getCacheDir(rootDir, baseCacheDir);
  const meta = await readMeta(dir);
  if (!meta || meta.version !== CACHE_VERSION) return null;
  const segments = meta.segments;
  const chunkSize = meta.chunk;
  if (!segments || !chunkSize) return null;
  const seg = (name: string): string => {
    const s = segments[name];
    if (!s) throw new Error(`manifest has no ${name}`);
    return join(dir, s.file);
  };
  try {
    const [{ paths }, graph, callgraph, fps] = await Promise.all([
      readGz<{ paths: string[] }>(seg('table.json.gz')),
      readGz<GraphSeg>(seg('graph.json.gz')),
      readGz<{ symbolEdges: SlimSymbolEdge[] }>(seg('callgraph.json.gz')),
      readFingerprints(seg('fingerprints.json'), segments['fingerprints.json'].h),
    ]);
    const chunkCount = Math.ceil(paths.length / chunkSize);
    const files = new Map<string, IndexedFile>();
    const ctIndex = new Map<string, string[]>();
    for (let n = 0; n < chunkCount; n++) {
      const [core, build] = await Promise.all([
        readGz<CoreFile[]>(seg(`core-${n}.json.gz`)),
        readGz<BuildFile[]>(seg(`build-${n}.json.gz`)),
      ]);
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
            const list = ctIndex.get(t);
            if (list) list.push(rel); else ctIndex.set(t, [rel]);
          }
        }
        const fp = fps[idx];
        files.set(rel, makeLight({
          id: rel, path: meta.rootDir + sep + rel, relativePath: rel, language,
          exports: b.e, hasDefaultExport: (flags & 4) !== 0, hash: b.h,
          lineCount, tokenEstimate, importedByCount, transitiveImportedByCount, isBarrel, isTestFile,
          reexportRatio: b.rr, packageName: b.pn,
          ...(fp?.[0] ? { mtimeMs: fp[0], sizeBytes: fp[1] } : {}),
          ...(b.x ?? {}),
        }, slim.map((s) => new LightSymbol(rel, s[0], s[1], s[2]))));
      }
    }
    const order = new Map<string, number>();
    paths.forEach((p, i) => { if (p) order.set(p, i); });
    const loaded: CodebaseIndex = {
      rootDir: meta.rootDir,
      indexedAt: meta.timestamp,
      gitHead: meta.gitHead,
      files,
      ...decodeGraph(paths, graph),
      symbolEdges: decodeSymbolEdges(paths, files, callgraph.symbolEdges),
    };
    const savedFp = Array.from({ length: chunkCount }, (_v, n) => chunkFingerprint(loaded, paths, n, chunkSize));
    pagers.set(loaded, {
      dir, chunk: chunkSize, slots: paths, order, nextOrder: paths.length, ctIndex, savedFp, manifest: segments,
    });
    cacheSource.set(loaded, { dir, gen: meta.gen });
    return loaded;
  } catch {
    return null;
  }
}

/** Page chunk `n` (as written by the last load/save) back to full files. Files already full are left alone. */
async function hydrateChunk(index: CodebaseIndex, pager: Pager, n: number): Promise<void> {
  const seg = (name: string): string => {
    const s = pager.manifest[name];
    if (!s) throw new Error(`paged index: manifest has no ${name}`);
    return join(pager.dir, s.file);
  };
  const [core, build] = await Promise.all([
    readGz<CoreFile[]>(seg(`core-${n}.json.gz`)),
    readGz<BuildFile[]>(seg(`build-${n}.json.gz`)),
  ]);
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
  segs: Manifest, chunkFp: string[], encoded: IndexedFile[],
): void {
  for (const f of encoded) {
    if (index.files.get(f.id) === f && !isLight(f)) index.files.set(f.id, toLight(f));
  }
  pager.dir = dir;
  pager.slots = paths;
  pager.manifest = segs;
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
