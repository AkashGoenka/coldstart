/**
 * The keeper's paged index (B2): every file stays in `index.files`, but a file the keeper is not working on is
 * held as a LIGHT file — only the fields the whole-repo patch steps read (paths, counts, flags, exports, hash,
 * package/resolver fields, fingerprints, and symbol name/kind/startLine). The heavy fields (imports,
 * contentTokens, full symbols with calls) stay on disk in the file's core/build chunk and are paged in
 * (`hydrateFiles` in disk-cache.ts) before a patch touches the file or a save has to re-encode its chunk.
 *
 * Reading a heavy field of a light file THROWS. A missed code path must fail loudly (patch → rebuild, tests red),
 * never silently encode empty imports into the cache.
 *
 * Only the keeper loads a paged index (`loadCachedIndexPaged`). Every reader and every in-process build keeps
 * using full files; a paged index whose every chunk is hydrated is exactly today's index.
 */
import { createHash } from 'node:crypto';
import type { CodebaseIndex, IndexedFile, SymbolKind } from '../types.js';
import type { CoreFile, BuildFile } from './codec.js';
import { CONTENT_TOKEN_DF_MIN, CONTENT_TOKEN_DF_MAX } from '../indexer/content-tokens.js';

export class LightAccessError extends Error {
  constructor(field: string) { super(`paged index: read of heavy field "${field}" on a light file (hydrate it first)`); }
}

const heavy = (field: string) => ({
  get(): never { throw new LightAccessError(field); },
  enumerable: false,
  configurable: false,
});

/** Prototype of every light file: heavy fields are throwing getters. */
const LIGHT_FILE_PROTO: object = Object.create(Object.prototype, {
  imports: heavy('imports'),
  contentTokens: heavy('contentTokens'),
});

export function isLight(f: IndexedFile): boolean {
  return Object.getPrototypeOf(f) === LIGHT_FILE_PROTO;
}

/** A light file's symbol: what the whole-repo steps read (C++ definition index, sketches, kb anchors, symbol-ref
 *  encoding). Everything else throws. */
export class LightSymbol {
  constructor(
    private readonly fileId: string,
    readonly name: string,
    readonly kind: SymbolKind,
    readonly startLine: number,
  ) {}
  get id(): string { return `${this.fileId}#${this.name}`; }
  get endLine(): never { throw new LightAccessError('symbol.endLine'); }
  get isExported(): never { throw new LightAccessError('symbol.isExported'); }
  get calls(): never { throw new LightAccessError('symbol.calls'); }
  get extendsName(): never { throw new LightAccessError('symbol.extendsName'); }
  get implementsNames(): never { throw new LightAccessError('symbol.implementsNames'); }
  get annotations(): never { throw new LightAccessError('symbol.annotations'); }
}

/** Fields copied onto a light file, verbatim. Optional ones only when present, so `'x' in f` keeps its meaning. */
const LIGHT_FIELDS = [
  'id', 'path', 'relativePath', 'language', 'exports', 'hasDefaultExport', 'hash', 'lineCount', 'tokenEstimate',
  'importedByCount', 'transitiveImportedByCount', 'isBarrel', 'isTestFile',
] as const;
const LIGHT_OPTIONAL = [
  'reexportRatio', 'packageName', 'mtimeMs', 'sizeBytes',
  'constantReferences', 'partialDeclarations', 'eloquentRelations', 'containerResolutions',
  'djangoConventionRefs', 'submoduleImportCandidates', 'cppDeclarations',
] as const;

export function toLight(f: IndexedFile): IndexedFile {
  const l = Object.create(LIGHT_FILE_PROTO) as Record<string, unknown>;
  for (const k of LIGHT_FIELDS) l[k] = f[k];
  for (const k of LIGHT_OPTIONAL) if (f[k] !== undefined) l[k] = f[k];
  l.symbols = f.symbols.map((s) => new LightSymbol(f.id, s.name, s.kind, s.startLine));
  return l as unknown as IndexedFile;
}

/** A light file straight from its fields (the keeper's paged load builds these without a full file first, so the
 *  load leaves less garbage behind — V8 keeps the pages garbage passed through). `fields` = LIGHT_FIELDS + any of
 *  LIGHT_OPTIONAL; undefined optionals are dropped. */
export function makeLight(fields: Record<string, unknown>, symbols: LightSymbol[]): IndexedFile {
  const l = Object.create(LIGHT_FILE_PROTO) as Record<string, unknown>;
  for (const k of LIGHT_FIELDS) l[k] = fields[k];
  for (const k of LIGHT_OPTIONAL) if (fields[k] !== undefined) l[k] = fields[k];
  l.symbols = symbols;
  return l as unknown as IndexedFile;
}

/** Hydration: the full file decoded from disk, with every light field taken from memory (memory is authoritative:
 *  a neighbour's patch may have moved importedByCount, a touch-without-change may have moved mtime). */
export function mergeLightInto(full: IndexedFile, light: IndexedFile): IndexedFile {
  const l = light as unknown as Record<string, unknown>;
  const out = full as unknown as Record<string, unknown>;
  for (const k of LIGHT_FIELDS) out[k] = l[k];
  for (const k of LIGHT_OPTIONAL) {
    if (Object.prototype.hasOwnProperty.call(l, k)) out[k] = l[k];
    else delete out[k];
  }
  return full;
}

/**
 * Keeper-side state of a paged index.
 *  - `slots`: the file table as written by the last load/save. A deleted file leaves '' in its slot (no
 *    renumbering, so a delete re-encodes one chunk, not the repo); new files are appended.
 *  - `order`: live file id → position. Saved files = their slot; files added since the last save get positions
 *    after every slot, in the order they entered `index.files` — so `order` always sorts like Map order.
 *  - `ctIndex`: every content token → the eligible files holding it (buildContentTokenPostings' eligibility), in
 *    Map order; a token only one file holds (most of them) maps to that id itself, not to a list. Lets a patch keep
 *    the df 2–5 postings exact without reading every file's contentTokens.
 *  - `savedFp`: per chunk, the light-field fingerprint at the last load/save (see chunkFingerprint).
 *  - `gen`: the index.db generation this index mirrors (a save's, or the one it was loaded from); undefined for a
 *    build's spill pager. `read` refuses to serve a chunk from any other generation.
 *  - `read`: the core/build tuples of chunk `n` as last loaded/saved, for hydration (index.db rows for the keeper,
 *    the spill files for a streamed build).
 */
export interface Pager {
  chunk: number;
  slots: string[];
  order: Map<string, number>;
  nextOrder: number;
  ctIndex: Map<string, string | string[]>;
  savedFp: string[];
  gen?: number;
  read(n: number): Promise<{ core: CoreFile[]; build: BuildFile[] }>;
}

export const pagers = new WeakMap<CodebaseIndex, Pager>();
export const pagerOf = (index: CodebaseIndex): Pager | undefined => pagers.get(index);

/** buildContentTokenPostings' eligibility (src/indexer/content-tokens.ts). */
export function ctEligible(f: IndexedFile): boolean {
  return !f.isTestFile && !f.isBarrel && !!f.contentTokens;
}

/**
 * The core-chunk fields of a file that can change WITHOUT the file itself being patched (a neighbour's import
 * moves importedByCount; a barrel hop moves transitiveImportedByCount), plus the slot layout. A chunk whose files
 * are all light and whose fingerprint equals the one recorded when it was last written is, by construction, what
 * is on disk: comparing it is how a save skips the chunk without tracking edits. Returned as a sha1 (the raw string
 * is ~100 bytes per file, 8 MB held for nothing on JMRI).
 */
export function chunkFingerprint(index: CodebaseIndex, slots: string[], n: number, chunk: number): string {
  let s = '';
  for (let i = n * chunk; i < Math.min((n + 1) * chunk, slots.length); i++) {
    const id = slots[i];
    const f = id ? index.files.get(id) : undefined;
    s += f
      ? `${id}\u0001${f.language},${f.lineCount},${f.tokenEstimate},${f.importedByCount},${f.transitiveImportedByCount},${f.isBarrel ? 1 : 0}${f.isTestFile ? 1 : 0}${f.hasDefaultExport ? 1 : 0}\u0002`
      : '\u0002';
  }
  return createHash('sha1').update(s).digest('base64url');
}

function insertByOrder(list: string[], id: string, order: Map<string, number>): void {
  const o = order.get(id)!;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (order.get(list[mid])! < o) lo = mid + 1; else hi = mid;
  }
  list.splice(lo, 0, id);
}

function holders(pager: Pager, token: string): readonly string[] {
  const held = pager.ctIndex.get(token);
  return held === undefined ? [] : typeof held === 'string' ? [held] : held;
}
function setHolders(pager: Pager, token: string, ids: string[]): void {
  if (ids.length === 0) pager.ctIndex.delete(token);
  else pager.ctIndex.set(token, ids.length === 1 ? ids[0] : ids);
}

/**
 * Patch Phase 8 for a paged index: move the changed files' tokens in `ctIndex`, then re-derive only the touched
 * tokens' postings. Equal to buildContentTokenPostings over all files (same membership, same per-token file order);
 * the postings Map's KEY order differs, which nothing reads (consumers only `get`) and the save canonicalizes.
 */
export function patchContentPostings(
  index: CodebaseIndex,
  pager: Pager,
  removed: IndexedFile[],
  added: IndexedFile[],
): void {
  const touched = new Set<string>();
  for (const f of removed) {
    if (!ctEligible(f)) continue;
    for (const t of Object.keys(f.contentTokens!)) {
      const held = pager.ctIndex.get(t);
      if (held === undefined) continue;
      const left = typeof held === 'string' ? (held === f.id ? [] : [held]) : held.filter((id) => id !== f.id);
      setHolders(pager, t, left);
      touched.add(t);
    }
  }
  for (const f of added) {
    if (!ctEligible(f)) continue;
    for (const t of Object.keys(f.contentTokens!)) {
      const list = holders(pager, t).slice();
      insertByOrder(list, f.id, pager.order);
      setHolders(pager, t, list);
      touched.add(t);
    }
  }
  for (const t of touched) {
    const list = holders(pager, t);
    if (list.length >= CONTENT_TOKEN_DF_MIN && list.length <= CONTENT_TOKEN_DF_MAX) {
      index.contentTokenPostings.set(t, list.slice());
    } else {
      index.contentTokenPostings.delete(t);
    }
  }
}
