// All shared interfaces and types for coldstart

export type Language =
  | 'typescript'
  | 'javascript'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'csharp'
  | 'cpp'
  | 'ruby'
  | 'php'
  | 'swift'
  | 'kotlin'
  | 'dart'
  | 'vue'
  | 'svelte'
  | 'astro'
  | 'graphql'
  | 'yaml'
  | 'toml'
  | 'env'
  | 'xml'
  | 'groovy'
  | 'erb'
  | 'haml'
  | 'slim'
  | 'html'
  | 'css'
  | 'json'
  | 'markdown';

export type EdgeType =
  | 'import'
  | 'dynamic-import'
  | 'reexport'
  | 'mod-decl'      // Rust mod declarations
  | 'include';      // C/C++ #include

// Symbol-level types (TS/JS only, v4)
export type SymbolKind = 'function' | 'class' | 'interface' | 'type' | 'constant' | 'method';

export type SymbolEdgeType = 'calls' | 'extends' | 'implements' | 'exports';

/** A call site: a callee name (post-resolution, may be a symbolId) and the line in the caller where it appears.
 *  line === 0 means the line is unknown (older index, or an extractor that has not yet been backfilled). */
/** How a call names its receiver: `foo()` (bare), `self.foo()` / `this.foo()` (self), `obj.foo()` (other). */
export type CallRecv = 'bare' | 'self' | 'other';

export interface CallSite {
  name: string;
  line: number;
  /** Extractor-internal (Python/Ruby/Java): stripped by qualifyLocalCalls before the parse result leaves the extractor. */
  recv?: CallRecv;
}

export interface SymbolNode {
  id: string;               // fileId + '#' + name, e.g. "src/auth.ts#AuthService"
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  isExported: boolean;
  calls: CallSite[];        // call sites within body (intra-file resolved to full IDs in .name)
  extendsName?: string;     // class only: parent class name
  implementsNames: string[]; // class only: interface names
  annotations?: string[];   // Java only: annotation names attached to this symbol
}

export interface SymbolEdge {
  from: string;         // symbolId or fileId
  to: string;           // symbolId or fileId
  type: SymbolEdgeType;
  line?: number;        // call-site line in the `from` symbol's file (calls edges only; 0/undefined = unknown)
}

/** What `index.symbolEdges` promises: ordered, countable, appendable. A SymbolEdge[] everywhere except the keeper's
 *  paged index, which packs them (src/cache/symbol-edge-table.ts). */
export interface SymbolEdgeList extends Iterable<SymbolEdge> {
  readonly length: number;
  push(edge: SymbolEdge): number;
}

export interface IndexedFile {
  id: string;               // relative path, used as stable key
  path: string;             // absolute path
  relativePath: string;     // relative to root
  language: Language;
  exports: string[];        // named exports extracted by parser
  hasDefaultExport: boolean;
  imports: string[];        // raw import specifiers
  hash: string;             // MD5 of content
  lineCount: number;
  tokenEstimate: number;    // content.length / 4
  importedByCount: number;  // number of files that import this file (set after graph phase)
  transitiveImportedByCount: number; // importedByCount + one barrel hop (not a full transitive closure)
  isBarrel: boolean;        // true if this is an index.ts re-export barrel
  isTestFile: boolean;      // true if any path segment is a test/automation directory
  symbols: SymbolNode[];    // symbol-level nodes within this file (TS/JS only)
  reexportRatio?: number;   // TS/JS only: ratio of re-export statements to total export statements
  packageName?: string;     // Namespace-bearing langs (Java/Kotlin/C#): declared package/namespace, e.g. "com.example.auth". Anchors resolution to the AST declaration, not directory layout — see resolvers/java.ts, resolvers/csharp.ts.
  constantReferences?: string[][];  // Ruby only: ordered FQCN candidate groups (nesting-aware) to resolve via autoload
  partialDeclarations?: Array<{ kind: 'class' | 'struct' | 'interface' | 'record'; name: string; namespace?: string }>;  // C# only: partial type declarations
  eloquentRelations?: Array<{ targetClass: string; line: number }>;  // PHP only: Eloquent relationship class references
  containerResolutions?: Array<{ targetClass: string; line: number }>;  // PHP only: DI container class references
  djangoConventionRefs?: Array<{ kind: string; value: string }>;  // Python only: Django convention string refs (middleware, auth backends, etc.)
  submoduleImportCandidates?: string[];  // Python only: `from pkg import sub` bonus specifiers — resolve to an edge if a file exists, but a miss is NOT counted as unresolved (most are symbol imports)
  cppDeclarations?: Array<[string, 0 | 1]>;  // C++ headers only: functions declared without a body, [qualified name, 1 = class member]. symbol-edges.ts maps a call through the header to the definition in a .cpp.
  contentTokens?: Record<string, number>;  // shaped full-body tokens → provenance bits (TOKEN_IN_CODE | TOKEN_IN_STRING); absent for excluded files (vendored, markdown)
  mtimeMs?: number;         // fs.stat at index time — the cheap staleness fingerprint (with sizeBytes)
  sizeBytes?: number;
}

export interface Edge {
  from: string;             // file id
  to: string;               // file id
  type: EdgeType;
  specifier: string;        // raw import string
}

export interface CodebaseIndex {
  rootDir: string;
  files: Map<string, IndexedFile>;       // id → IndexedFile
  edges: Edge[];                         // file-level import edges
  symbolEdges: SymbolEdgeList;           // symbol-level edges (calls, extends, implements, exports)
  outEdges: Map<string, string[]>;       // fileId → [fileId] (imports)
  inEdges: Map<string, string[]>;        // fileId → [fileId] (importers)
  contentTokenPostings: Map<string, string[]>;  // rare content token (df 2–5) → fileIds; derived from files' contentTokens, rebuilt on load/patch
  indexedAt: number;                    // Date.now()
  gitHead: string;                      // HEAD commit hash or ''
  profile?: 'find' | 'gs' | 'full';     // set on partial cache loads; absent = full. A partial index must never be saved or patched.
}

export interface WalkedFile {
  absolutePath: string;
  relativePath: string;
  language: Language;
}

export interface ParsedFile {
  imports: string[];
  exports: string[];
  hasDefaultExport: boolean;
  hash: string;
  lineCount: number;
  tokenEstimate: number;
  symbols: SymbolNode[];    // symbol-level nodes (TS/JS only, empty for other languages)
  reexportRatio?: number;   // TS/JS only
  packageName?: string;     // Namespace-bearing langs (Java/Kotlin/C#): declared package/namespace — anchors resolution to the AST declaration (see resolvers/java.ts, resolvers/csharp.ts)
  constantReferences?: string[][];  // Ruby only: ordered FQCN candidate groups (nesting-aware) to resolve via autoload
  partialDeclarations?: Array<{ kind: 'class' | 'struct' | 'interface' | 'record'; name: string; namespace?: string }>;  // C# only: partial type declarations
  eloquentRelations?: Array<{ targetClass: string; line: number }>;  // PHP only: Eloquent relationship class references
  containerResolutions?: Array<{ targetClass: string; line: number }>;  // PHP only: DI container class references
  djangoConventionRefs?: Array<{ kind: string; value: string }>;  // Python only: Django convention string refs
  submoduleImportCandidates?: string[];  // Python only: `from pkg import sub` bonus specifiers (see IndexedFile)
  cppDeclarations?: Array<[string, 0 | 1]>;  // C++ headers only (see IndexedFile)
  contentTokens?: Record<string, number>;  // shaped full-body tokens → provenance bits (see IndexedFile)
  timedOut?: boolean;  // the parse hit the time limit (parse-guard.ts) → indexed by path only
}

export interface CacheMeta {
  rootDir: string;
  gitHead: string;
  fileCount: number;
  timestamp: number;
  version: string;
}
