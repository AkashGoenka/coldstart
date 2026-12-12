/**
 * The index as ONE SQLite file, `index.db` beside the gz segments (SQLite storage track, step A: written on every
 * save, read only by tests until the readers move over). The engine is the SQLite bundled into the native module
 * (crates/find/src/db.rs): the find ranker reads the same file through it, and two SQLite copies in one process drop
 * each other's POSIX locks.
 *
 * It holds exactly what the gz cache holds, in the same encodings (codec.ts), so `loadIndexDb` decodes to the same
 * CodebaseIndex as `loadCachedIndex(…, 'full')` (tests/index-db.test.ts):
 *
 *   meta        version, gen, rootDir, gitHead, fileCount, timestamp, slots (file-table length incl. '' holes)
 *   files       one row per non-empty slot: light columns, symbols / contentTokens / build entry as JSON, fingerprint
 *   adj         out/in import adjacency per slot (only non-empty)
 *   edges       import edges; call_edges: symbol edges (SymRef split into slot / symbol index / raw string)
 *   runs        both edge lists kept IN MEMORY ORDER (gs lists callers in that order), as runs of consecutive edges
 *               with the same source file; a run's position is a REAL `seq`, so a run can be put between two others
 *   blobs       content-token postings (one JSON value; phase 2 makes it a table)
 *
 * Compare, don't track (like the gz save): every save compares what memory holds with what the db holds and writes
 * only rows that differ — per file by a row hash, per edge run by (source file, hash) in order. Nothing records what
 * changed. A save is one transaction, so a reader sees the previous save or this one, never a mix.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { CACHE_VERSION } from '../constants.js';
import type { CodebaseIndex, IndexedFile } from '../types.js';
import {
  decodeFile, decodeGraph, decodeSymbolEdges,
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

interface StoredFile { path: string; h: string; mtime: number; size: number }

/**
 * One save's writes, inside one transaction. Created by `openIndexDbWriter`, which also says whether the db holds
 * exactly the previous gz generation (`inSync`): only then may the save leave a reused chunk's rows alone.
 * Any failure rolls back and turns the writer into a no-op (logged): the gz cache is still the source of truth in
 * step A, and the next save finds the db out of sync and writes every row.
 */
export class IndexDbWriter {
  private failed = false;
  private stored = new Map<number, StoredFile>();
  private written = new Set<number>();

  private constructor(private db: NativeDb, readonly inSync: boolean) {}

  static async open(dir: string, prevGen: number | undefined): Promise<IndexDbWriter | null> {
    let db: NativeDb | null = null;
    try {
      db = openDb(await loadDb(), dir, false);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
      let meta = readMeta(db);
      if (meta.schema !== SCHEMA_VERSION || meta.version !== CACHE_VERSION) {
        db.exec(TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join(''));
        meta = {};
      }
      db.exec(SCHEMA);
      const w = new IndexDbWriter(db, prevGen !== undefined && meta.gen === prevGen);
      db.exec('BEGIN IMMEDIATE');
      for (const [slot, path, h, mtime, size] of db.query('SELECT slot, path, h, mtime, size FROM files')) {
        w.stored.set(slot as number, { path: path as string, h: h as string, mtime: mtime as number, size: size as number });
      }
      return w;
    } catch (e) {
      logFail(e);
      try { db?.close(); } catch { /* ignore */ }
      return null;
    }
  }

  private guard(fn: () => void): void {
    if (this.failed) return;
    try { fn(); } catch (e) {
      this.failed = true;
      logFail(e);
      try { this.db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
      try { this.db.close(); } catch { /* ignore */ }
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
    edges: CoreEdge[]; out: number[][]; inn: number[][]; postingsJson: string; symEdges: SlimSymbolEdge[];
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
      syncRuns(db, KIND_CALLS, symEdges.length, (i) => refKey(symEdges[i][0]),
        (i) => { const e = symEdges[i]; return `${refStr(e[0])},${refStr(e[1])},${e[2]},${e[3]}\n`; },
        (i) => { const [f, t, ty, line] = symEdges[i]; return [...splitRef(f), ...splitRef(t), ty, line]; });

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

  /** Give up without writing (the gz save failed before its commit). */
  abort(): void {
    this.guard(() => { this.db.exec('ROLLBACK'); this.db.close(); });
    this.failed = true;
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
    const out: number[][] = paths.map(() => []);
    const inn: number[][] = paths.map(() => []);
    for (const [slot, o, i] of db.query('SELECT slot, out, inn FROM adj')) {
      out[slot as number] = JSON.parse(o as string) as number[];
      inn[slot as number] = JSON.parse(i as string) as number[];
    }
    const postings = JSON.parse((db.query("SELECT data FROM blobs WHERE name = 'postings'")[0]?.[0] as string) ?? '{}') as Record<string, number[]>;
    const edges = db.query('SELECT from_slot, to_slot, type, specifier FROM edges ORDER BY run, pos') as unknown as CoreEdge[];
    const symRaw = db.query('SELECT from_slot, from_si, from_raw, to_slot, to_si, to_raw, type, line FROM call_edges ORDER BY run, pos')
      .map(([fs, fsi, fr, ts, tsi, tr, ty, line]): SlimSymbolEdge => [joinRef(fs, fsi, fr), joinRef(ts, tsi, tr), ty as number, line as number]);
    db.exec('COMMIT');
    const graph: GraphSeg = { edges, out, in: inn, postings };
    return {
      rootDir,
      indexedAt: meta.timestamp as number,
      gitHead: (meta.gitHead ?? undefined) as unknown as string, // as the gz loader: absent → undefined
      files,
      ...decodeGraph(paths, graph),
      symbolEdges: decodeSymbolEdges(paths, files, symRaw),
    };
  } catch {
    return null;
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

export async function indexDbWriter(dir: string, prevGen: number | undefined): Promise<IndexDbWriter | null> {
  return IndexDbWriter.open(dir, prevGen);
}
