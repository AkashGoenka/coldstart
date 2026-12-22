/**
 * The index as ONE SQLite file, `index.db` — the only store of the index since cache v21. The engine is the SQLite
 * bundled into the native module
 * (crates/find/src/db.rs): the find ranker reads the same file through it, and two SQLite copies in one process drop
 * each other's POSIX locks.
 *
 * It stores the codec.ts encodings, so `loadIndexDb` decodes back to exactly the CodebaseIndex that was saved
 * (tests/paged-index.test.ts, tests/stream-build.test.ts):
 *
 *   meta        version, gen, rootDir, gitHead, fileCount, timestamp, slots (file-table length incl. '' holes)
 *   files       one row per non-empty slot: light columns, symbols / contentTokens / build entry as JSON, fingerprint
 *   adj         out/in import adjacency per slot (only non-empty)
 *   edges       import edges; call_edges: symbol edges (SymRef split into slot / symbol index / raw string)
 *   runs        both edge lists kept IN MEMORY ORDER (gs lists callers in that order), as runs of consecutive edges
 *               with the same source file; a run's position is a REAL `seq`, so a run can be put between two others
 *   blobs       content-token postings (one JSON value; phase 2 makes it a table)
 *
 * Compare, don't track: every save compares what memory holds with what the db holds and writes
 * only rows that differ — per file by a row hash, per edge run by (source file, hash) in order. Nothing records what
 * changed. A save is one transaction, so a reader sees the previous save or this one, never a mix.
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { CACHE_VERSION } from '../constants.js';
import type { CodebaseIndex, IndexedFile, SymbolEdge } from '../types.js';
import {
  decodeFile, decodeGraph, decodeSymbolEdges, EMPTY_CORE, EMPTY_BUILD,
  type CoreFile, type BuildFile, type CoreEdge, type SlimSymbolEdge, type SymRef, type GraphSeg,
} from './codec.js';

type Val = number | string | Buffer | null;
interface NativeDb {
  exec(sql: string): void;
  runMany(sql: string, rows: Val[][]): number;
  query(sql: string, params?: Val[]): Val[][];
  close(): void;
}
type DbCtor = new (path: string, readonly?: boolean) => NativeDb;
interface Binding {
  dbOpen(path: string, readonly?: boolean): number;
  dbExec(h: number, sql: string): void;
  dbRunMany(h: number, sql: string, rows: Val[][]): number;
  dbQuery(h: number, sql: string, params?: Val[]): Val[][];
  dbClose(h: number): void;
}

let ctor: Promise<DbCtor> | null = null;
/** The native module's handle-based SQLite functions (crates/find/src/db.rs), as a connection object. */
export function loadDb(): Promise<DbCtor> {
  ctor ??= import(new URL('../../native/index.js', import.meta.url).href).then((b: Binding) => class implements NativeDb {
    private h: number;
    constructor(path: string, readonly?: boolean) { this.h = b.dbOpen(path, readonly); }
    exec(sql: string): void { b.dbExec(this.h, sql); }
    runMany(sql: string, rows: Val[][]): number { return b.dbRunMany(this.h, sql, rows); }
    query(sql: string, params?: Val[]): Val[][] { return b.dbQuery(this.h, sql, params); }
    close(): void { b.dbClose(this.h); }
  });
  return ctor;
}

export const INDEX_DB = 'index.db';
/** Bumped when the tables change shape; a db with another value is dropped and rewritten from memory. */
const SCHEMA_VERSION = '1';
const TABLES = ['meta', 'files', 'adj', 'runs', 'edges', 'call_edges', 'blobs'];
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files(slot INTEGER PRIMARY KEY, path TEXT NOT NULL, language TEXT, line_count INT,
  token_estimate INT, imported_by INT, transitive INT, flags INT, sym TEXT, ct TEXT, build TEXT, mtime REAL, size INT,
  h TEXT);
CREATE TABLE IF NOT EXISTS adj(slot INTEGER PRIMARY KEY, out TEXT, inn TEXT);
CREATE TABLE IF NOT EXISTS runs(kind INT, seq REAL, key TEXT, n INT, h TEXT, PRIMARY KEY(kind, seq)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS edges(run REAL, pos INT, from_slot INT, to_slot INT, type TEXT, specifier TEXT,
  PRIMARY KEY(run, pos)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS edges_from ON edges(from_slot);
CREATE INDEX IF NOT EXISTS edges_to ON edges(to_slot);
CREATE TABLE IF NOT EXISTS call_edges(run REAL, pos INT, from_slot INT, from_si INT, from_raw TEXT, to_slot INT,
  to_si INT, to_raw TEXT, type INT, line INT, PRIMARY KEY(run, pos)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS call_to ON call_edges(to_slot);
CREATE INDEX IF NOT EXISTS call_from ON call_edges(from_slot);
CREATE TABLE IF NOT EXISTS blobs(name TEXT PRIMARY KEY, h TEXT, data TEXT) WITHOUT ROWID;`;

const KIND_EDGES = 0, KIND_CALLS = 1;
const EDGE_TABLE = { [KIND_EDGES]: 'edges', [KIND_CALLS]: 'call_edges' } as const;
const EDGE_INSERT = {
  [KIND_EDGES]: 'INSERT INTO edges VALUES (?,?,?,?,?,?)',
  [KIND_CALLS]: 'INSERT INTO call_edges VALUES (?,?,?,?,?,?,?,?,?,?)',
} as const;
// Rows per runMany call. Small on purpose: a batch lives across many scavenges, and under the keeper's
// --max-semi-space-size=1 it is promoted to old space; 20k-row batches cost a JMRI rebuild ~+50-90 MB peak, 1k ~0.
const BATCH = 1000;

const sha = (s: string): string => createHash('sha1').update(s).digest('base64url');

function openDb(Db: DbCtor, dir: string, readonly: boolean): NativeDb {
  const db = new Db(join(dir, INDEX_DB), readonly);
  db.exec('PRAGMA busy_timeout=10000');
  return db;
}

function readMeta(db: NativeDb): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  try {
    for (const [k, v] of db.query('SELECT k, v FROM meta')) out[k as string] = JSON.parse(v as string);
  } catch { /* no meta table yet */ }
  return out;
}

function runMany(db: NativeDb, sql: string, rows: Val[][]): void {
  for (let i = 0; i < rows.length; i += BATCH) db.runMany(sql, rows.slice(i, i + BATCH));
}

/** SymRef → [slot, symbolIndex, raw]: a file endpoint, a symbol of a file, or an unresolvable id kept verbatim. */
function splitRef(r: SymRef): [Val, Val, Val] {
  if (typeof r === 'number') return [r, null, null];
  if (typeof r === 'string') return [null, null, r];
  return [r[0], r[1], null];
}
function refKey(r: SymRef): number | string {
  return typeof r === 'number' ? r : typeof r === 'string' ? `r:${fileOfRef(r)}` : r[0];
}
function refStr(r: SymRef): string {
  return typeof r === 'number' ? String(r) : typeof r === 'string' ? JSON.stringify(r) : `${r[0]}:${r[1]}`;
}
function joinRef(slot: Val, si: Val, raw: Val): SymRef {
  if (raw !== null) return raw as string;
  return si !== null ? [slot as number, si as number] : (slot as number);
}

/** The call edges of one save, encoded when asked for: a list of all of them would only live until the commit. */
export interface SymEdgeRows { length: number; from(i: number): SymRef; at(i: number): SlimSymbolEdge }

interface StoredFile { path: string; h: string; mtime: number; size: number }

/**
 * One save's writes, inside one transaction. Created by `IndexDbWriter.open`, which also reports the generation the
 * db holds (`storedGen`): only a save of memory that mirrors exactly that generation (`inSync`) may leave a reused
 * chunk's rows alone. index.db is the only store: any failure rolls back and THROWS, so the save fails and the
 * keeper retries — nothing is half-written.
 */
export class IndexDbWriter {
  private failed = false;
  private stored = new Map<number, StoredFile>();
  private written = new Set<number>();

  private constructor(private db: NativeDb, readonly storedGen: number | undefined) {}

  /** The db holds exactly generation `gen` (the one the saved memory was loaded from or last saved as). */
  inSync(gen: number | undefined): boolean { return gen !== undefined && this.storedGen === gen; }

  static async open(dir: string): Promise<IndexDbWriter> {
    let db: NativeDb | null = null;
    try {
      db = openDb(await loadDb(), dir, false);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      // Write lock FIRST, then read the stored generation: read before the lock, another writer's commit could land
      // in between and `storedGen` would describe rows this save then compares against.
      db.exec('BEGIN IMMEDIATE');
      let meta = readMeta(db);
      if (meta.schema !== SCHEMA_VERSION || meta.version !== CACHE_VERSION) {
        db.exec(TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join(''));
        meta = {};
      }
      db.exec(SCHEMA);
      const w = new IndexDbWriter(db, typeof meta.gen === 'number' ? meta.gen : undefined);
      for (const [slot, path, h, mtime, size] of db.query('SELECT slot, path, h, mtime, size FROM files')) {
        w.stored.set(slot as number, { path: path as string, h: h as string, mtime: mtime as number, size: size as number });
      }
      return w;
    } catch (e) {
      try { db?.exec('ROLLBACK'); } catch { /* not in a transaction */ }
      try { db?.close(); } catch { /* ignore */ }
      throw e;
    }
  }

  private guard(fn: () => void): void {
    if (this.failed) return;
    try { fn(); } catch (e) {
      this.failed = true;
      try { this.db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
      try { this.db.close(); } catch { /* ignore */ }
      throw e;
    }
  }

  /** Write (when they differ from the stored row) the files of one chunk: [slot, id, core, build, file]. */
  files(rows: Array<[number, string, CoreFile, BuildFile, IndexedFile]>): void {
    this.guard(() => {
      const out: Val[][] = [];
      for (const [slot, id, c, b, f] of rows) {
        this.written.add(slot);
        const sym = JSON.stringify(c[6]);
        const ct = c[7] === 0 ? null : JSON.stringify(c[7]);
        const build = JSON.stringify(b);
        const h = sha(`${id}\u0001${c[0]},${c[1]},${c[2]},${c[3]},${c[4]},${c[5]}\u0001${sym}\u0001${ct}\u0001${build}`);
        const mtime = f.mtimeMs ?? 0, size = f.sizeBytes ?? 0;
        const prev = this.stored.get(slot);
        if (prev && prev.path === id && prev.h === h) continue;
        out.push([slot, id, c[0], c[1], c[2], c[3], c[4], c[5], sym, ct, build, mtime, size, h]);
        this.stored.set(slot, { path: id, h, mtime, size });
      }
      runMany(this.db, 'INSERT OR REPLACE INTO files VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', out);
    });
  }

  /**
   * Everything else, then COMMIT. `paths` is the saved file table ('' = deleted slot), `fps` its fingerprints.
   * Throws (→ rolled back) if a slot this save did not write is missing or names another file: that can only mean
   * the db was not in sync, and committing would leave it wrong.
   */
  finish(args: {
    index: CodebaseIndex; gen: number; paths: string[]; fps: Array<[number, number]>;
    edges: CoreEdge[]; out: number[][]; inn: number[][]; postingsJson: string; symEdges: SymEdgeRows;
  }): void {
    this.guard(() => {
      const { db } = this;
      const { paths, fps } = args;
      // deleted / dropped slots, and the not-written-but-must-exist check
      const del: Val[][] = [];
      for (const slot of this.stored.keys()) if (slot >= paths.length || !paths[slot]) del.push([slot]);
      runMany(db, 'DELETE FROM files WHERE slot = ?', del);
      for (const [s] of del) this.stored.delete(s as number);
      for (let s = 0; s < paths.length; s++) {
        if (!paths[s] || this.written.has(s)) continue;
        if (this.stored.get(s)?.path !== paths[s]) throw new Error(`index.db: slot ${s} (${paths[s]}) is not stored`);
      }
      // fingerprints: compared for every slot, since a reused chunk's mtime/size can move without its content
      const fpUpd: Val[][] = [];
      for (let s = 0; s < paths.length; s++) {
        const st = paths[s] ? this.stored.get(s) : undefined;
        if (st && (st.mtime !== fps[s][0] || st.size !== fps[s][1])) fpUpd.push([fps[s][0], fps[s][1], s]);
      }
      runMany(db, 'UPDATE files SET mtime = ?, size = ? WHERE slot = ?', fpUpd);

      // adjacency
      const storedAdj = new Map<number, string>();
      for (const [slot, o, i] of db.query('SELECT slot, out, inn FROM adj')) storedAdj.set(slot as number, `${o}\u0001${i}`);
      const adjPut: Val[][] = [];
      const adjDel: Val[][] = [];
      for (let s = 0; s < paths.length; s++) {
        const o = args.out[s] ?? [], i = args.inn[s] ?? [];
        const prev = storedAdj.get(s);
        storedAdj.delete(s);
        if (!o.length && !i.length) { if (prev !== undefined) adjDel.push([s]); continue; }
        const oj = JSON.stringify(o), ij = JSON.stringify(i);
        if (prev !== `${oj}\u0001${ij}`) adjPut.push([s, oj, ij]);
      }
      for (const s of storedAdj.keys()) adjDel.push([s]);
      runMany(db, 'DELETE FROM adj WHERE slot = ?', adjDel);
      runMany(db, 'INSERT OR REPLACE INTO adj VALUES (?,?,?)', adjPut);

      // postings
      const ph = sha(args.postingsJson);
      const prevP = db.query("SELECT h FROM blobs WHERE name = 'postings'")[0]?.[0];
      if (prevP !== ph) db.runMany('INSERT OR REPLACE INTO blobs VALUES (?,?,?)', [['postings', ph, args.postingsJson]]);

      // edge lists, order-exact
      // rows are produced on demand (never the whole list as row arrays: that cost a JMRI rebuild ~+110 MB peak).
      // Run key = the source file's slot (a raw, unresolvable source keeps its file part).
      const { edges, symEdges } = args;
      syncRuns(db, KIND_EDGES, edges.length, (i) => edges[i][0],
        (i) => { const e = edges[i]; return `${e[0]},${e[1]},${e[2]},${JSON.stringify(e[3])}\n`; },
        (i) => edges[i] as Val[]);
      syncRuns(db, KIND_CALLS, symEdges.length, (i) => refKey(symEdges.from(i)),
        (i) => { const e = symEdges.at(i); return `${refStr(e[0])},${refStr(e[1])},${e[2]},${e[3]}\n`; },
        (i) => { const [f, t, ty, line] = symEdges.at(i); return [...splitRef(f), ...splitRef(t), ty, line]; });

      const ix = args.index;
      const meta: Record<string, unknown> = {
        schema: SCHEMA_VERSION, version: CACHE_VERSION, gen: args.gen, rootDir: ix.rootDir, gitHead: ix.gitHead ?? null,
        fileCount: ix.files.size, timestamp: ix.indexedAt, slots: paths.length,
      };
      runMany(db, 'INSERT OR REPLACE INTO meta VALUES (?,?)', Object.entries(meta).map(([k, v]) => [k, JSON.stringify(v)]));
      db.exec('COMMIT');
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      db.close();
    });
  }

  /** Give up without writing (the save failed before its commit). A no-op once a write already failed or committed. */
  abort(): void {
    if (this.failed) return;
    this.failed = true;
    try { this.db.exec('ROLLBACK'); } catch { /* committed or not in a transaction */ }
    try { this.db.close(); } catch { /* ignore */ }
  }
}

function logFail(e: unknown): void {
  process.stderr.write(`[coldstart] index.db write skipped: ${e instanceof Error ? e.message : String(e)}\n`);
}

/**
 * Make the stored edge list of `kind` equal `rows` (in order), rewriting only what differs. Memory's list is cut into
 * runs of consecutive rows with the same key (source file). Walking memory's runs in order against the stored ones:
 * a stored run with the same key and hash at or after the cursor is kept (stored runs skipped on the way are
 * deleted); anything else is written at the cursor, with a `seq` between its neighbours. A patch removes a file's
 * edges where they were and appends its new ones at the end (src/indexer/patch.ts), so a one-file edit rewrites one run.
 */
function syncRuns(
  db: NativeDb, kind: number, n: number,
  keyOf: (i: number) => number | string, rowStr: (i: number) => string, row: (i: number) => Val[],
): void {
  const table = EDGE_TABLE[kind as 0 | 1], insert = EDGE_INSERT[kind as 0 | 1];
  const mem: Array<{ key: string; start: number; end: number; h: string }> = [];
  // Every save hashes every run (that IS the compare), so this loop is the hot part of a keeper save: one string per
  // run, one sha1 per run, keys compared as numbers — no per-row JSON, arrays or slices (those cost JMRI ~240 ms).
  for (let i = 0; i < n;) {
    const key = keyOf(i);
    let str = '';
    let j = i;
    do { str += rowStr(j); j++; } while (j < n && keyOf(j) === key);
    mem.push({ key: String(key), start: i, end: j, h: sha(str) });
    i = j;
  }
  const stored = db.query('SELECT seq, key, h FROM runs WHERE kind = ? ORDER BY seq', [kind])
    .map(([seq, key, h]) => ({ seq: seq as number, key: key as string, h: h as string }));
  const at = new Map<string, number[]>();
  stored.forEach((r, i) => {
    const k = `${r.key}\u0001${r.h}`;
    const l = at.get(k);
    if (l) l.push(i); else at.set(k, [i]);
  });

  const del: number[] = [];
  const ins: Array<{ seq: number; run: (typeof mem)[number] }> = [];
  let p = 0;
  let prevSeq: number | null = null;
  let exhausted = false;
  for (const run of mem) {
    const l = at.get(`${run.key}\u0001${run.h}`);
    while (l && l.length && l[0] < p) l.shift();
    if (l && l.length) {
      const j = l.shift()!;
      for (let k = p; k < j; k++) del.push(stored[k].seq);
      prevSeq = stored[j].seq;
      p = j + 1;
      continue;
    }
    const next = p < stored.length ? stored[p].seq : null;
    let seq: number;
    if (prevSeq === null) seq = next === null ? 1 : next - 1;
    else if (next === null) seq = prevSeq + 1;
    else {
      seq = (prevSeq + next) / 2;
      if (!(seq > prevSeq && seq < next)) { exhausted = true; break; }
    }
    ins.push({ seq, run });
    prevSeq = seq;
  }
  for (let k = p; k < stored.length && !exhausted; k++) del.push(stored[k].seq);

  if (exhausted) {
    // no room left between two runs (after ~50 inserts at one spot): renumber everything
    db.exec(`DELETE FROM ${table}; DELETE FROM runs WHERE kind = ${kind}`);
    del.length = 0;
    ins.length = 0;
    mem.forEach((run, i) => ins.push({ seq: i + 1, run }));
  }
  runMany(db, `DELETE FROM ${table} WHERE run = ?`, del.map((s) => [s]));
  runMany(db, 'DELETE FROM runs WHERE kind = ? AND seq = ?', del.map((s) => [kind, s]));
  runMany(db, 'INSERT INTO runs VALUES (?,?,?,?,?)', ins.map(({ seq, run }) => [kind, seq, run.key, run.end - run.start, run.h]));
  let batch: Val[][] = [];
  for (const { seq, run } of ins) {
    for (let i = run.start; i < run.end; i++) {
      batch.push([seq, i - run.start, ...row(i)]);
      if (batch.length >= BATCH) { db.runMany(insert, batch); batch = []; }
    }
  }
  if (batch.length) db.runMany(insert, batch);
}

/** The source file of an edge endpoint id (`path` or `path#symbol`): the run key. */
export function fileOfRef(ref: string): string {
  const h = ref.indexOf('#');
  return h > 0 ? ref.slice(0, h) : ref;
}

/**
 * The whole index from `index.db`, decoded to what `loadCachedIndex(root, base, 'full')` returns. One read
 * transaction, so it is one save's snapshot. Null when there is no db or it is from another format.
 */
export async function loadIndexDb(dir: string): Promise<CodebaseIndex | null> {
  return (await loadIndexDbGen(dir))?.index ?? null;
}

/** loadIndexDb, plus the generation the snapshot holds. */
export async function loadIndexDbGen(dir: string): Promise<{ index: CodebaseIndex; gen: number } | null> {
  let db: NativeDb;
  try { db = openDb(await loadDb(), dir, true); } catch { return null; }
  try {
    db.exec('BEGIN');
    const meta = readMeta(db);
    if (meta.schema !== SCHEMA_VERSION || meta.version !== CACHE_VERSION) return null;
    const slots = meta.slots as number;
    const rootDir = meta.rootDir as string;
    const paths: string[] = new Array<string>(slots).fill('');
    const rows = db.query('SELECT slot, path, language, line_count, token_estimate, imported_by, transitive, flags, sym, ct, build, mtime, size FROM files ORDER BY slot');
    for (const r of rows) paths[r[0] as number] = r[1] as string;
    const files = new Map<string, IndexedFile>();
    for (const [slot, path, lang, lines, tokens, imp, trans, flags, sym, ct, build, mtime, size] of rows) {
      const core = [lang, lines, tokens, imp, trans, flags, JSON.parse(sym as string), ct === null ? 0 : JSON.parse(ct as string)] as CoreFile;
      void slot;
      files.set(path as string, decodeFile(path as string, rootDir, core, JSON.parse(build as string) as BuildFile, [mtime as number, size as number]));
    }
    const graph = readGraph(db, paths);
    const symRaw = readCallEdges(db);
    db.exec('COMMIT');
    return {
      gen: meta.gen as number,
      index: {
        rootDir,
        indexedAt: meta.timestamp as number,
        gitHead: (meta.gitHead ?? undefined) as unknown as string, // absent → undefined
        files,
        ...decodeGraph(paths, graph),
        symbolEdges: decodeSymbolEdges(paths, files, symRaw),
      },
    };
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** The graph half of a snapshot (adjacency, postings, file edges), still slot-encoded. */
function readGraph(db: NativeDb, paths: string[]): GraphSeg {
  const out: number[][] = paths.map(() => []);
  const inn: number[][] = paths.map(() => []);
  for (const [slot, o, i] of db.query('SELECT slot, out, inn FROM adj')) {
    out[slot as number] = JSON.parse(o as string) as number[];
    inn[slot as number] = JSON.parse(i as string) as number[];
  }
  const postings = JSON.parse((db.query("SELECT data FROM blobs WHERE name = 'postings'")[0]?.[0] as string) ?? '{}') as Record<string, number[]>;
  const edges = db.query('SELECT from_slot, to_slot, type, specifier FROM edges ORDER BY run, pos') as unknown as CoreEdge[];
  return { edges, out, in: inn, postings };
}

/** Every call edge in order. */
function readCallEdges(db: NativeDb): SlimSymbolEdge[] {
  return db.query('SELECT from_slot, from_si, from_raw, to_slot, to_si, to_raw, type, line FROM call_edges ORDER BY run, pos')
    .map(([fs, fsi, fr, ts, tsi, tr, ty, line]): SlimSymbolEdge => [joinRef(fs, fsi, fr), joinRef(ts, tsi, tr), ty as number, line as number]);
}

/** The same edges handed over `CALL_PAGE` at a time, so the keeper's load never holds all the rows (V8 keeps the heap
 *  pages they passed through). (run, pos) is the table's primary key, so each page is a range read. */
const CALL_PAGE = 4096;
function eachCallEdge(db: NativeDb, fn: (e: SlimSymbolEdge) => void): void {
  let run: Val = null, pos: Val = -1;
  for (;;) {
    const rows: Val[][] = db.query(
      `SELECT from_slot, from_si, from_raw, to_slot, to_si, to_raw, type, line, run, pos FROM call_edges
       ${run === null ? '' : 'WHERE (run, pos) > (?, ?)'} ORDER BY run, pos LIMIT ${CALL_PAGE}`, run === null ? [] : [run, pos]);
    for (const [fs, fsi, fr, ts, tsi, tr, ty, line] of rows) fn([joinRef(fs, fsi, fr), joinRef(ts, tsi, tr), ty as number, line as number]);
    if (rows.length < CALL_PAGE) return;
    [run, pos] = rows[rows.length - 1].slice(8);
  }
}

const CHUNK_COLS = 'slot, language, line_count, token_estimate, imported_by, transitive, flags, sym, ct, build, mtime, size';
/** Rows of slots [start, end) as the chunk tuples the codec decodes ('' slots, which have no row, get the empties). */
function readChunkRows(db: NativeDb, start: number, end: number): { core: CoreFile[]; build: BuildFile[]; fps: Array<[number, number] | undefined> } {
  const core: CoreFile[] = new Array<CoreFile>(end - start).fill(EMPTY_CORE);
  const build: BuildFile[] = new Array<BuildFile>(end - start).fill(EMPTY_BUILD);
  const fps: Array<[number, number] | undefined> = new Array<[number, number] | undefined>(end - start).fill(undefined);
  for (const [slot, lang, lines, tokens, imp, trans, flags, sym, ct, bld, mtime, size] of
    db.query(`SELECT ${CHUNK_COLS} FROM files WHERE slot >= ? AND slot < ? ORDER BY slot`, [start, end])) {
    const j = (slot as number) - start;
    core[j] = [lang, lines, tokens, imp, trans, flags, JSON.parse(sym as string), ct === null ? 0 : JSON.parse(ct as string)] as CoreFile;
    build[j] = JSON.parse(bld as string) as BuildFile;
    fps[j] = [mtime as number, size as number];
  }
  return { core, build, fps };
}

/** What the keeper's paged load needs besides the per-chunk file rows. */
export interface DbSnapshot {
  rootDir: string; timestamp: number; gitHead: string | undefined; gen: number;
  paths: string[]; graph: GraphSeg;
}

/**
 * The keeper's load: ONE read transaction (one save's snapshot), the file rows handed to `onChunk` `chunk` slots at a
 * time so the heavy fields of the whole repo are never in memory together, then the call edges one by one, then the
 * rest of the graph. Null when there is no db or
 * it is from another format.
 */
export async function loadIndexDbPaged(
  dir: string, chunk: number,
  onChunk: (n: number, core: CoreFile[], build: BuildFile[], fps: Array<[number, number] | undefined>, paths: string[], rootDir: string) => void,
  onCallEdge: (e: SlimSymbolEdge, paths: string[]) => void,
): Promise<DbSnapshot | null> {
  let db: NativeDb;
  try { db = openDb(await loadDb(), dir, true); } catch { return null; }
  try {
    db.exec('BEGIN');
    const meta = readMeta(db);
    if (meta.schema !== SCHEMA_VERSION || meta.version !== CACHE_VERSION || typeof meta.gen !== 'number') return null;
    const slots = meta.slots as number;
    const paths: string[] = new Array<string>(slots).fill('');
    for (const [slot, path] of db.query('SELECT slot, path FROM files')) paths[slot as number] = path as string;
    for (let n = 0; n * chunk < slots; n++) {
      const { core, build, fps } = readChunkRows(db, n * chunk, Math.min((n + 1) * chunk, slots));
      onChunk(n, core, build, fps, paths, meta.rootDir as string);
    }
    eachCallEdge(db, (e) => onCallEdge(e, paths));
    const graph = readGraph(db, paths);
    db.exec('COMMIT');
    return {
      rootDir: meta.rootDir as string, timestamp: meta.timestamp as number,
      gitHead: (meta.gitHead ?? undefined) as string | undefined, gen: meta.gen, paths, graph,
    };
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * Hydration: the core/build tuples of slots [start, end) — only if the db still holds generation `gen`, the one the
 * paged index mirrors. (A rebuild child that replaced the rows leaves the keeper's memory describing a generation the
 * db no longer has; serving its files from the new rows would mix two saves, so this throws and the caller reloads.)
 */
export async function readDbChunk(dir: string, gen: number, start: number, end: number): Promise<{ core: CoreFile[]; build: BuildFile[] }> {
  const db = openDb(await loadDb(), dir, true);
  try {
    db.exec('BEGIN');
    if (readMeta(db).gen !== gen) throw new Error(`index.db moved on from generation ${gen}: reload the index`);
    const { core, build } = readChunkRows(db, start, end);
    db.exec('COMMIT');
    return { core, build };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/**
 * Stamp a new git head (and timestamp) into index.db's meta without a save — updateCachedGitHead's db half, run
 * before it rewrites meta.json (as a save commits the db first). Only when the db holds generation `gen` (the one
 * meta.json names): a db out of sync gets rewritten by the next save anyway. Never throws; false = the stamp did not
 * commit (e.g. the db stayed write-locked past busy_timeout) — the caller must then leave meta.json alone too, or the
 * two disagree on the head until the next save.
 */
export async function stampIndexDbHead(dir: string, gen: number | undefined, gitHead: string, timestamp: number): Promise<boolean> {
  let db: NativeDb | null = null;
  try {
    db = openDb(await loadDb(), dir, false);
    db.exec('BEGIN IMMEDIATE');
    const meta = readMeta(db);
    if (meta.schema === SCHEMA_VERSION && meta.version === CACHE_VERSION && gen !== undefined && meta.gen === gen) {
      db.runMany('INSERT OR REPLACE INTO meta VALUES (?,?)', [['gitHead', JSON.stringify(gitHead)], ['timestamp', JSON.stringify(timestamp)]]);
    }
    db.exec('COMMIT');
    return true;
  } catch (e) {
    logFail(e);
    try { db?.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}


// ---------------------------------------------------------------------------
// Streamed build's spill: a throwaway SQLite file, one row per chunk
// ---------------------------------------------------------------------------

export const SPILL_DB = 'spill.db';

/**
 * Where the keeper's build child parks each chunk's heavy data (`spill-<pid>/spill.db`) until its streamed save pages
 * it back in. Temp data read back once: no journal, no fsync. Every call is synchronous, so a chunk's objects are
 * never alive across an await (see spillChunk).
 */
export class SpillDb {
  private constructor(private db: NativeDb) {}

  static async open(spillDir: string): Promise<SpillDb> {
    const db = new (await loadDb())(join(spillDir, SPILL_DB), false);
    try {
      db.exec('PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; '
        + 'CREATE TABLE IF NOT EXISTS chunks(n INTEGER PRIMARY KEY, core TEXT NOT NULL, build TEXT NOT NULL)');
    } catch (e) {
      try { db.close(); } catch { /* ignore */ }
      throw e;
    }
    return new SpillDb(db);
  }

  put(n: number, coreJson: string, buildJson: string): void {
    this.db.runMany('INSERT OR REPLACE INTO chunks VALUES (?,?,?)', [[n, coreJson, buildJson]]);
  }

  read(n: number): { core: CoreFile[]; build: BuildFile[] } {
    const row = this.db.query('SELECT core, build FROM chunks WHERE n = ?', [n])[0];
    if (!row) throw new Error(`spill has no chunk ${n}`);
    return { core: JSON.parse(row[0] as string) as CoreFile[], build: JSON.parse(row[1] as string) as BuildFile[] };
  }

  /** Idempotent. Must run before the spill dir is removed (Windows can't delete an open file). */
  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }
}

// ---------------------------------------------------------------------------
// Lazy reader (find / gs): an index that reads rows on demand
// ---------------------------------------------------------------------------

/** The open read transaction behind a lazy index (one save's snapshot), for helpers that query it directly. */
interface LazyHandle {
  db: NativeDb; slotOf: Map<string, number>; paths: string[]; closed: boolean;
  files: Map<string, IndexedFile>; prefetch(ids: string[]): void; warm(): void;
  /** No indexed path contains '#', so every symbol id `path#name` names its file unambiguously (computed on first use). */
  hashFree?: boolean;
  /** Tracked snapshots only (a long-lived reader's): the probe connection's `PRAGMA data_version`, read BEFORE this
   *  snapshot's transaction began, and the db file's inode — see lazyIndexIsCurrent. */
  version?: number; ino: number; dbPath: string; paused: boolean;
}
const lazyHandles = new WeakMap<CodebaseIndex, LazyHandle>();

// no `ct`: contentTokens is read per file on first access (a candidate row would otherwise carry it for nothing)
const FILE_COLS = 'slot, path, language, line_count, token_estimate, imported_by, transitive, flags, sym, ct IS NOT NULL';

/**
 * A read-only CodebaseIndex over `index.db` that equals `loadCachedIndex(…, profile)` for every read the readers do,
 * without decoding all files: every path is loaded (so has / size / keys are in memory), a file's row is read on its
 * first `get` and its symbols / contentTokens are parsed on first access; adjacency is read per file, postings on first
 * use, import edges only when something touches `edges`. Iterating `files` still works (one query for all rows) — just
 * not lazily. The index holds ONE read transaction until `closeLazyIndex` (or process exit): one save's snapshot.
 */
export async function openIndexDbLazy(
  dir: string, profile: 'find' | 'gs', opts: { track?: boolean } = {},
): Promise<{ index: CodebaseIndex; gen: number } | null> {
  let db: NativeDb;
  const dbPath = join(dir, INDEX_DB);
  // read BEFORE the snapshot begins: a commit in between makes the snapshot newer than its recorded version, which
  // only costs one needless reopen later (never a stale reuse)
  const ino = inoOf(dbPath);
  let probeVersion: number | undefined;
  try {
    const Db = await loadDb();
    if (opts.track) probeVersion = probeDataVersion(Db, dbPath, ino);
    db = openDb(Db, dir, true);
  } catch { return null; }
  try {
    db.exec('BEGIN');
    const meta = readMeta(db);
    if (meta.schema !== SCHEMA_VERSION || meta.version !== CACHE_VERSION) { db.exec('COMMIT'); db.close(); return null; }
    const rootDir = meta.rootDir as string;
    const paths: string[] = new Array<string>(meta.slots as number).fill('');
    const slotOf = new Map<string, number>();
    for (const [slot, path] of db.query('SELECT slot, path FROM files ORDER BY slot')) {
      paths[slot as number] = path as string;
      slotOf.set(path as string, slot as number);
    }

    const makeFile = (r: Val[]): IndexedFile => {
      const [slot, path, lang, lines, tokens, imp, trans, flags, sym, hasCt] = r;
      const rel = path as string;
      const core = (): CoreFile => [lang, lines, tokens, imp, trans, flags, JSON.parse(sym as string), 0] as CoreFile;
      // decodeFile without build data or fingerprint = what the gz 'find'/'gs' profiles decode
      const f = decodeFile(rel, rootDir, [lang, lines, tokens, imp, trans, flags, [], 0] as CoreFile, undefined, undefined);
      Object.defineProperty(f, 'symbols', {
        configurable: true, enumerable: true,
        get() { const v = decodeFile(rel, rootDir, core(), undefined, undefined).symbols; Object.defineProperty(f, 'symbols', { value: v, writable: true, enumerable: true, configurable: true }); return v; },
      });
      if (hasCt) {
        Object.defineProperty(f, 'contentTokens', {
          configurable: true, enumerable: true,
          get() { const v = JSON.parse(db.query('SELECT ct FROM files WHERE slot = ?', [slot])[0][0] as string) as Record<string, number>; Object.defineProperty(f, 'contentTokens', { value: v, writable: true, enumerable: true, configurable: true }); return v; },
        });
      }
      return f;
    };

    class LazyFiles extends Map<string, IndexedFile> {
      private cache = new Map<string, IndexedFile>();
      private all = false;
      override get(id: string): IndexedFile | undefined {
        const hit = this.cache.get(id);
        if (hit) return hit;
        const slot = slotOf.get(id);
        if (slot === undefined) return undefined;
        const row = db.query(`SELECT ${FILE_COLS} FROM files WHERE slot = ?`, [slot])[0];
        if (!row) return undefined;
        const f = makeFile(row);
        this.cache.set(id, f);
        return f;
      }
      /** Read the rows of `ids` not read yet in ONE query (find's ranked candidates: thousands of get()s otherwise). */
      prefetch(ids: string[]): void {
        const want: number[] = [];
        for (const id of ids) { const s = slotOf.get(id); if (s !== undefined && !this.cache.has(id)) want.push(s); }
        if (!want.length) return;
        for (const row of db.query(`SELECT ${FILE_COLS} FROM files WHERE slot IN (SELECT value FROM json_each(?))`, [JSON.stringify(want)])) {
          this.cache.set(row[1] as string, makeFile(row));
        }
      }
      override has(id: string): boolean { return slotOf.has(id); }
      override get size(): number { return slotOf.size; }
      override keys(): MapIterator<string> { return slotOf.keys(); }
      private loadAll(): void {
        if (this.all) return;
        for (const row of db.query(`SELECT ${FILE_COLS} FROM files ORDER BY slot`)) {
          const id = row[1] as string;
          if (!this.cache.has(id)) this.cache.set(id, makeFile(row));
        }
        this.all = true;
      }
      override *entries(): MapIterator<[string, IndexedFile]> { this.loadAll(); for (const id of slotOf.keys()) yield [id, this.cache.get(id)!]; }
      override *values(): MapIterator<IndexedFile> { for (const [, f] of this.entries()) yield f; }
      override [Symbol.iterator](): MapIterator<[string, IndexedFile]> { return this.entries(); }
      override forEach(cb: (v: IndexedFile, k: string, m: Map<string, IndexedFile>) => void): void { for (const [k, v] of this.entries()) cb(v, k, this); }
      override set(): this { throw new Error('index.db lazy index is read-only'); }
      override delete(): boolean { throw new Error('index.db lazy index is read-only'); }
    }

    // out/in adjacency, one row per file; an empty list reads as absent, like the gz decode
    const adjRow = new Map<number, [string[] | undefined, string[] | undefined]>();
    const adjOf = (slot: number): [string[] | undefined, string[] | undefined] => {
      let a = adjRow.get(slot);
      if (!a) {
        const r = db.query('SELECT out, inn FROM adj WHERE slot = ?', [slot])[0];
        const dec = (j: Val): string[] | undefined => {
          const l = JSON.parse(j as string) as number[];
          return l.length ? l.map((t) => paths[t]) : undefined;
        };
        a = r ? [dec(r[0]), dec(r[1])] : [undefined, undefined];
        adjRow.set(slot, a);
      }
      return a;
    };
    class LazyAdj extends Map<string, string[]> {
      private full: Map<string, string[]> | null = null;
      constructor(private side: 0 | 1) { super(); }
      override get(id: string): string[] | undefined {
        if (this.full) return this.full.get(id);
        const slot = slotOf.get(id);
        return slot === undefined ? undefined : adjOf(slot)[this.side];
      }
      override has(id: string): boolean { return this.get(id) !== undefined; }
      private loadAll(): Map<string, string[]> {
        if (!this.full) {
          const m = new Map<string, string[]>();
          for (const [slot] of db.query('SELECT slot FROM adj ORDER BY slot')) {
            const l = adjOf(slot as number)[this.side];
            if (l) m.set(paths[slot as number], l);
          }
          this.full = m;
        }
        return this.full;
      }
      override get size(): number { return this.loadAll().size; }
      override keys(): MapIterator<string> { return this.loadAll().keys(); }
      override values(): MapIterator<string[]> { return this.loadAll().values(); }
      override entries(): MapIterator<[string, string[]]> { return this.loadAll().entries(); }
      override [Symbol.iterator](): MapIterator<[string, string[]]> { return this.loadAll().entries(); }
      override forEach(cb: (v: string[], k: string, m: Map<string, string[]>) => void): void { this.loadAll().forEach((v, k) => cb(v, k, this)); }
      override set(): this { throw new Error('index.db lazy index is read-only'); }
      override delete(): boolean { throw new Error('index.db lazy index is read-only'); }
    }

    // postings: one JSON value today, parsed on first use
    class LazyPostings extends Map<string, string[]> {
      private loaded: Map<string, string[]> | null = null;
      private m(): Map<string, string[]> {
        if (!this.loaded) {
          const raw = JSON.parse((db.query("SELECT data FROM blobs WHERE name = 'postings'")[0]?.[0] as string) ?? '{}') as Record<string, number[]>;
          this.loaded = new Map(Object.entries(raw).map(([t, refs]) => [t, refs.map((r) => paths[r])]));
        }
        return this.loaded;
      }
      override get(k: string): string[] | undefined { return this.m().get(k); }
      override has(k: string): boolean { return this.m().has(k); }
      override get size(): number { return this.m().size; }
      override keys(): MapIterator<string> { return this.m().keys(); }
      override values(): MapIterator<string[]> { return this.m().values(); }
      override entries(): MapIterator<[string, string[]]> { return this.m().entries(); }
      override [Symbol.iterator](): MapIterator<[string, string[]]> { return this.m().entries(); }
      override forEach(cb: (v: string[], k: string, m: Map<string, string[]>) => void): void { this.m().forEach((v, k) => cb(v, k, this)); }
      override set(): this { throw new Error('index.db lazy index is read-only'); }
      override delete(): boolean { throw new Error('index.db lazy index is read-only'); }
    }

    const files = new LazyFiles();
    const postings = new LazyPostings();
    const h: LazyHandle = {
      db, slotOf, paths, closed: false, files, prefetch: (ids) => files.prefetch(ids), warm: () => { postings.has(''); },
      version: probeVersion, ino, dbPath, paused: false,
    };
    const index = {
      rootDir,
      indexedAt: meta.timestamp as number,
      gitHead: (meta.gitHead ?? undefined) as unknown as string,
      files,
      outEdges: new LazyAdj(0),
      inEdges: new LazyAdj(1),
      contentTokenPostings: postings,
      profile,
    } as unknown as CodebaseIndex;
    let edges: CodebaseIndex['edges'] | null = null;
    Object.defineProperty(index, 'edges', {
      enumerable: true,
      get: () => edges ??= (db.query('SELECT from_slot, to_slot, type, specifier FROM edges ORDER BY run, pos') as unknown as CoreEdge[])
        .map(([f, t, type, specifier]) => ({ from: paths[f], to: paths[t], type, specifier })),
    });
    let symbolEdges: CodebaseIndex['symbolEdges'] | null = profile === 'find' ? [] : null;
    Object.defineProperty(index, 'symbolEdges', {
      enumerable: true,
      get: () => symbolEdges ??= decodeSymbolEdges(paths, files, readCallEdges(db)),
    });
    lazyHandles.set(index, h);
    if (probeVersion !== undefined) trackedOpen.set(dbPath, (trackedOpen.get(dbPath) ?? 0) + 1);
    return { index, gen: meta.gen as number };
  } catch {
    try { db.close(); } catch { /* ignore */ }
    return null;
  }
}

/** The import edges FROM one file, in index order — `index.edges.filter((e) => e.from === rel)` without loading every edge
 *  of a lazy index. */
export function importEdgesFrom(index: CodebaseIndex, rel: string): CodebaseIndex['edges'] {
  const h = lazyHandles.get(index);
  if (!h || h.closed) return index.edges.filter((e) => e.from === rel);
  const slot = h.slotOf.get(rel);
  if (slot === undefined) return [];
  return h.db.query('SELECT to_slot, type, specifier FROM edges WHERE from_slot = ? ORDER BY run, pos', [slot])
    .map(([t, type, specifier]) => ({ from: rel, to: h.paths[t as number], type: type as CodebaseIndex['edges'][number]['type'], specifier: specifier as string }));
}

const CALL_COLS = 'from_slot, from_si, from_raw, to_slot, to_si, to_raw, line';

/**
 * The `calls` symbol edges INTO one file's symbols (`into`) or OUT OF them (`from`), in index order — what scanning
 * `index.symbolEdges` for `to` / `from` among that file's symbol ids yields — read by slot instead of decoding all
 * ~216k JMRI edges. Null for any other index, or when some indexed path contains '#': only without one does every id
 * `path#name` split at its first '#', which is how the save encoded it, so that the edges naming file F's symbols are
 * EXACTLY the rows with slot F and a symbol index (an unresolvable endpoint is kept raw, and is never one of F's ids).
 */
export function lazyCallEdges(index: CodebaseIndex): { into(fileId: string): SymbolEdge[]; from(fileId: string): SymbolEdge[] } | null {
  const h = lazyHandles.get(index);
  if (!h || h.closed) return null;
  h.hashFree ??= !h.paths.some((p) => p.includes('#'));
  if (!h.hashFree) return null;
  const { db, slotOf, paths, files } = h;
  const ref = (slot: Val, si: Val, raw: Val): string => {
    if (raw !== null) return raw as string;
    const p = paths[slot as number];
    return si === null ? p : `${p}#${files.get(p)!.symbols[si as number].name}`;
  };
  const read = (col: 'to' | 'from', fileId: string): SymbolEdge[] => {
    const slot = slotOf.get(fileId);
    if (slot === undefined) return [];
    const rows = db.query(`SELECT ${CALL_COLS} FROM call_edges WHERE ${col}_slot = ? AND ${col}_si IS NOT NULL AND type = 0 ORDER BY run, pos`, [slot]);
    // the other ends' files, in one query (their symbols name the endpoints)
    const other = col === 'to' ? 0 : 3;
    h.prefetch([...new Set(rows.filter((r) => r[other] !== null).map((r) => paths[r[other] as number]))]);
    return rows.map(([fs, fsi, fr, ts, tsi, tr, line]) => ({
      from: ref(fs, fsi, fr), to: ref(ts, tsi, tr), type: 'calls',
      ...(line !== 0 ? { line: line as number } : {}),
    }));
  };
  return { into: (id) => read('to', id), from: (id) => read('from', id) };
}

/**
 * Every file's content tokens, in index order, skipping files without any — `for (const [id, f] of index.files)` over
 * `f.contentTokens` in one query instead of one per file. Null for any other index.
 *
 * `substrings` (lowercase): the caller only wants files with a token containing one of them, so a row whose JSON text
 * contains none is skipped unparsed (parsing is ~170 of ~190 ms on JMRI's 16k rows). Exact: a key sits verbatim in
 * the JSON text unless JSON escaped it, and lowercasing is per character for ASCII — so the check runs only on
 * printable-ASCII rows with no backslash (all of them: tokens are ASCII identifiers by their shape gate); any other
 * row is parsed as before. Rows skipped this way are files the caller would have skipped.
 */
export function lazyContentTokens(index: CodebaseIndex, substrings?: string[]): Iterable<[string, Record<string, number>]> | null {
  const h = lazyHandles.get(index);
  if (!h || h.closed) return null;
  const { db, paths } = h;
  const plain = /^[\x20-\x5b\x5d-\x7e]*$/; // printable ASCII minus backslash
  return (function* () {
    for (const [slot, ct] of db.query('SELECT slot, ct FROM files WHERE ct IS NOT NULL ORDER BY slot')) {
      const raw = ct as string;
      if (substrings && plain.test(raw)) {
        const lower = raw.toLowerCase();
        if (!substrings.some((s) => lower.includes(s))) continue;
      }
      yield [paths[slot as number], JSON.parse(raw) as Record<string, number>];
    }
  })();
}

/** Read many files' rows of a lazy index in one query (no-op for any other index). */
export function prefetchFiles(index: CodebaseIndex, ids: string[]): void {
  const h = lazyHandles.get(index);
  if (h && !h.closed) h.prefetch(ids);
}

/** Work a lazy index can do up front while the caller waits on something else (find: while Rust ranks). Exact, not a
 *  guess: only data every find page reads anyway (the postings). No-op for any other index. */
export function warmLazyIndex(index: CodebaseIndex): void {
  const h = lazyHandles.get(index);
  if (h && !h.closed) h.warm();
}

function inoOf(path: string): number {
  try { return statSync(path).ino; } catch { return -1; }
}

/**
 * End a lazy index's read transaction but keep the index (its row caches) and connection, for a long-lived reader
 * between calls: an open read transaction would starve the keeper's checkpoints. Only `resumeLazyIndex` may make it
 * usable again — read without a transaction, it could mix two saves.
 */
export function pauseLazyIndex(index: CodebaseIndex): void {
  const h = lazyHandles.get(index);
  if (!h || h.closed || h.paused) return;
  h.paused = true;
  try { h.db.exec('COMMIT'); } catch { /* ignore */ }
}

// One probe connection per db path, never inside a transaction: its `PRAGMA data_version` moves whenever any other
// connection commits (keeper saves, head stamps — other processes included). A snapshot's OWN connection cannot tell
// while its read transaction is open (it stays on its snapshot), which is exactly when a shared snapshot must be
// checked: a call arriving while another is in flight.
const probes = new Map<string, { db: NativeDb; ino: number }>();
// Open tracked snapshots per db path. The probe connection is closed with the last one: an open connection keeps
// index.db undeletable on Windows (EBUSY on cache cleanup / a rebuild's file swap), and it is re-opened by the next
// tracked open. A call that races the close just sees `lazyIndexIsCurrent` false and reopens (the safe direction).
const trackedOpen = new Map<string, number>();
function probeDataVersion(Db: DbCtor, dbPath: string, ino: number): number {
  let p = probes.get(dbPath);
  if (p && p.ino !== ino) { try { p.db.close(); } catch { /* ignore */ } probes.delete(dbPath); p = undefined; }
  if (!p) {
    const db = new Db(dbPath, true);
    db.exec('PRAGMA busy_timeout=10000');
    p = { db, ino };
    probes.set(dbPath, p);
  }
  return p.db.query('PRAGMA data_version')[0][0] as number;
}

/**
 * True when a TRACKED lazy index (openIndexDbLazy(…, { track: true })) is still the db's latest state: no connection
 * committed since its snapshot began and index.db is still the same file (a deleted and rewritten cache would leave
 * its connection reading the unlinked one). Works paused or mid-transaction. An untracked index → false.
 */
export function lazyIndexIsCurrent(index: CodebaseIndex): boolean {
  const h = lazyHandles.get(index);
  if (!h || h.closed || h.version === undefined) return false;
  const ino = inoOf(h.dbPath);
  if (ino !== h.ino) return false;
  try {
    const p = probes.get(h.dbPath);
    return p !== undefined && p.ino === ino && (p.db.query('PRAGMA data_version')[0][0] as number) === h.version;
  } catch {
    return false;
  }
}

/**
 * Begin a new read transaction for a paused, tracked lazy index. True only when it is still current
 * (lazyIndexIsCurrent), so every row already cached is exact; false → the caller closes it and opens a fresh one.
 */
export function resumeLazyIndex(index: CodebaseIndex): boolean {
  const h = lazyHandles.get(index);
  if (!h || h.closed) return false;
  if (!h.paused) return lazyIndexIsCurrent(index);
  try {
    h.db.exec('BEGIN');
    h.db.query("SELECT v FROM meta WHERE k = 'gen'"); // a read: the snapshot starts here
    if (!lazyIndexIsCurrent(index)) { h.db.exec('COMMIT'); h.paused = true; return false; }
    h.paused = false;
    return true;
  } catch {
    return false;
  }
}

/** End a lazy index's read transaction (a long-lived reader must, so the keeper's checkpoints are not starved). */
export function closeLazyIndex(index: CodebaseIndex): void {
  const h = lazyHandles.get(index);
  if (!h || h.closed) return;
  h.closed = true;
  if (!h.paused) try { h.db.exec('COMMIT'); } catch { /* ignore */ }
  try { h.db.close(); } catch { /* ignore */ }
  if (h.version !== undefined) {
    const left = (trackedOpen.get(h.dbPath) ?? 1) - 1;
    if (left > 0) trackedOpen.set(h.dbPath, left);
    else {
      trackedOpen.delete(h.dbPath);
      const p = probes.get(h.dbPath);
      if (p) { try { p.db.close(); } catch { /* ignore */ } probes.delete(h.dbPath); }
    }
  }
}
