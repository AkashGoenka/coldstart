/**
 * The cache's per-file and per-edge encodings, shared by the gz segments (disk-cache.ts) and the SQLite store
 * (index-db.ts) so both write and read exactly the same tuples. Moved here unchanged from disk-cache.ts.
 */
import { sep } from 'node:path';
import type {
  CodebaseIndex, IndexedFile, SymbolNode, Edge, SymbolEdge,
  Language, SymbolKind, EdgeType, SymbolEdgeType, CallSite,
} from '../types.js';

// ---------------------------------------------------------------------------
// Serialized shapes (tuples keep both bytes and parse time down)
// ---------------------------------------------------------------------------

// [name, kind, startLine, endLine, exported(0|1), extendsName|0, implementsNames|0]
export type SlimSymbol = [string, SymbolKind, number, number, number, string | 0, string[] | 0];
// [language, lineCount, tokenEstimate, importedByCount, transitiveImportedByCount,
//  flags(1=barrel|2=test|4=hasDefaultExport), symbols, contentTokens|0]
export type CoreFile = [Language, number, number, number, number, number, SlimSymbol[], Record<string, number> | 0];
// [fromRef, toRef, edgeType, specifier]
export type CoreEdge = [number, number, EdgeType, string];
// symbol ref: fileRef (a file endpoint) | [fileRef, symbolIndex] | raw string fallback
export type SymRef = number | [number, number] | string;
export type SlimSymbolEdge = [SymRef, SymRef, number, number]; // [from, to, typeIdx, line(0=unknown)]
// [calls [name,line][], annotations|0] per symbol, aligned to the core symbols array
export type BuildSymbol = [Array<[string, number]>, string[] | 0];
export interface BuildFile {
  e: string[];                            // exports
  i: string[];                            // imports
  h: string;                              // hash
  s: BuildSymbol[];                       // per-symbol build data
  rr?: number;                            // reexportRatio
  pn?: string;                            // packageName
  x?: Record<string, unknown>;            // resolver-specific optional fields
}

export const SYMBOL_EDGE_TYPES: SymbolEdgeType[] = ['calls', 'extends', 'implements', 'exports'];
export const RESOLVER_FIELDS = [
  'constantReferences', 'partialDeclarations', 'eloquentRelations',
  'containerResolutions', 'djangoConventionRefs', 'submoduleImportCandidates',
  'cppDeclarations',
] as const;

// A deleted file's slot in a paged save (v20): '' in the table, these in its core/build chunk and [0,0] in
// fingerprints. Every reader skips a slot whose path is ''. Slots are only compacted by a save of a non-paged
// index (a full build), so a delete in the keeper re-encodes one chunk instead of renumbering the whole table.
export const EMPTY_CORE: CoreFile = ['markdown', 0, 0, 0, 0, 0, [], 0];
export const EMPTY_BUILD: BuildFile = { e: [], i: [], h: '', s: [] };

/** One file's core tuple and build entry, as every save and the streamed build's spill write them. */
export function encodeFile(f: IndexedFile): [CoreFile, BuildFile] {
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

export interface GraphSeg { edges: CoreEdge[]; out: number[][]; in: number[][]; postings: Record<string, number[]> }

/** One file from its core tuple (+ build entry for the keeper, + fingerprint). */
export function decodeFile(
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
export function decodeGraph(paths: string[], graph: GraphSeg): Pick<CodebaseIndex, 'edges' | 'outEdges' | 'inEdges' | 'contentTokenPostings'> {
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
export function decodeSymbolEdges(paths: string[], files: Map<string, IndexedFile>, raw: SlimSymbolEdge[]): SymbolEdge[] {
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
