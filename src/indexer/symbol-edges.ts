import type { IndexedFile, SymbolEdge } from '../types.js';

const CPP_SOURCE_RE = /\.(cpp|cc|cxx|c|c\+\+)$/i;

/**
 * C++: where is a function DECLARED in header `hdr` defined? Callers include the
 * header, the body lives in a .cpp, so without this a call through a header never
 * resolves. Candidates: the header's same-stem sibling (`foo.h` → `foo.cpp`), then
 * the source files that directly #include it (`addrman_impl.h` → `addrman.cpp`,
 * `include/duckdb/x.hpp` → `src/x.cpp`). Name match: namespaces may be omitted on
 * either side, a class member's class must match, a free function never matches a
 * member. More than one defining file (build variants) → null, never a guess.
 * Audited on bitcoin + duckdb: 20/20 sampled links the right file on each.
 */
type CppDef = { id: string; name: string; file: IndexedFile };

function cppDefinitionOf(
  hdr: IndexedFile, q: string, member: boolean,
  defsNamed: (last: string) => CppDef[], includers: (hdrId: string) => Set<string>,
): string | null {
  const a = q.split('::');
  const stem = hdr.id.slice(0, hdr.id.lastIndexOf('.') + 1);
  let sibling: string | null = null, found: string | null = null, foundFile = '', several = false;
  for (const d of defsNamed(a.at(-1)!)) {
    const n = d.name;
    if (!(n === q || n.endsWith('::' + q) || q.endsWith('::' + n))) continue;
    const b = n.split('::');
    if (member ? a.at(-2) !== b.at(-2) : b.length > a.length) continue;
    if (d.file.isTestFile && !hdr.isTestFile) continue;
    if (d.file.id.startsWith(stem) && !d.file.id.slice(stem.length).includes('/')) { sibling ??= d.id; continue; }
    if (!includers(hdr.id).has(d.file.id)) continue;
    if (found && foundFile !== d.file.id) several = true;
    found ??= d.id; foundFile = foundFile || d.file.id;
  }
  return sibling ?? (several ? null : found);
}

/**
 * Build symbol-level edges for a set of files.
 *
 * For each symbol:
 * - exports: file → symbol (for exported symbols)
 * - calls: resolved to a qualified "fileId#name" edge where the callee name
 *   matches an export of one of the file's resolved imports; bare names that
 *   cannot be resolved are kept as-is (external/dynamic calls).
 * - extends / implements: stored as bare names (resolved at query time)
 *
 * @param files      The files to build edges for.
 * @param outEdges   File-level import graph: fileId → [importedFileId, ...]
 * @param allFiles   Full file map used to look up exports of imported files.
 *                   For buildIndex this is the same set as `files`; for patch
 *                   it is the full index.files map (includes unchanged files).
 */
export function buildSymbolEdges(
  files: IndexedFile[],
  outEdges: Map<string, string[]>,
  allFiles: Map<string, IndexedFile>,
  // File-level importers (fileId → [fileId that imports it]). Only C++ header →
  // definition mapping needs it; without it that pass is skipped.
  inEdges?: Map<string, string[]>,
): SymbolEdge[] {
  return symbolEdgeLinker(outEdges, allFiles, inEdges)(files);
}

/**
 * buildSymbolEdges with its repo-wide lookups (exports, suffix index, C++ caches) built ONCE, for linking the files
 * in several calls: the streamed build links one 512-file chunk at a time (rebuilding the lookups per chunk cost
 * ~0.7 s on JMRI). Each file's edges depend only on that file plus the light fields of `allFiles`, so the
 * concatenated output equals one buildSymbolEdges over every file. `allFiles`' exports and C++ fields must not
 * change between calls.
 */
export function symbolEdgeLinker(
  outEdges: Map<string, string[]>,
  allFiles: Map<string, IndexedFile>,
  inEdges?: Map<string, string[]>,
): (files: IndexedFile[]) => SymbolEdge[] {
  // Pre-build export lookup: fileId → Set<exportedSymbolName>
  const exportsByFile = new Map<string, Set<string>>();
  // Suffix index for qualified names: fileId → Map<suffix, fullExportName>.
  // Java methods are stored as "Class.method"; Ruby as "Class::method" or "Module::Class".
  // Bare callees ("method") need to resolve back to the qualified export.
  // If a file has two exports with the same suffix (rare in practice), drop both
  // from the suffix index so we don't pick arbitrarily.
  const suffixIndexByFile = new Map<string, Map<string, string>>();
  for (const [id, file] of allFiles) {
    exportsByFile.set(id, new Set(file.exports));
    const suffixMap = new Map<string, string>();
    const ambiguous = new Set<string>();
    for (const exp of file.exports) {
      // Split on last '.' or '::'. Tree-sitter Java/Ruby extractors don't mix separators.
      const dotIdx = exp.lastIndexOf('.');
      const colonIdx = exp.lastIndexOf('::');
      const sepIdx = Math.max(dotIdx, colonIdx);
      if (sepIdx <= 0) continue;
      const sepLen = colonIdx === sepIdx ? 2 : 1;
      const suffix = exp.slice(sepIdx + sepLen);
      if (!suffix) continue;
      if (suffixMap.has(suffix)) ambiguous.add(suffix);
      else suffixMap.set(suffix, exp);
    }
    for (const a of ambiguous) suffixMap.delete(a);
    suffixIndexByFile.set(id, suffixMap);
  }

  // C++ header declarations, by last name segment, built per header on first use.
  const cppDeclIndex = new Map<string, Map<string, Array<[string, 0 | 1]>>>();
  const cppDeclsNamed = (hdr: IndexedFile, last: string): Array<[string, 0 | 1]> | undefined => {
    let m = cppDeclIndex.get(hdr.id);
    if (!m) {
      m = new Map();
      for (const d of hdr.cppDeclarations ?? []) {
        const k = d[0].slice(d[0].lastIndexOf(':') + 1);
        (m.get(k) ?? m.set(k, []).get(k)!).push(d);
      }
      cppDeclIndex.set(hdr.id, m);
    }
    return m.get(last);
  };
  const cppDefMemo = new Map<string, string | null>();
  // Function/method definitions in C++ source files, by last name segment (built once,
  // on the first header lookup) — bodies in headers already resolve as exports.
  let cppDefs: Map<string, CppDef[]> | undefined;
  const cppDefsNamed = (last: string): CppDef[] => {
    if (!cppDefs) {
      cppDefs = new Map();
      for (const f of allFiles.values()) {
        if (f.language !== 'cpp' || !CPP_SOURCE_RE.test(f.id)) continue;
        for (const s of f.symbols) {
          if (s.kind !== 'function' && s.kind !== 'method') continue;
          const k = s.name.slice(s.name.lastIndexOf(':') + 1);
          (cppDefs.get(k) ?? cppDefs.set(k, []).get(k)!).push({ id: s.id, name: s.name, file: f });
        }
      }
    }
    return cppDefs.get(last) ?? [];
  };
  const cppIncluders = new Map<string, Set<string>>();
  const includersOf = (hdrId: string): Set<string> =>
    cppIncluders.get(hdrId) ?? cppIncluders.set(hdrId, new Set(inEdges?.get(hdrId) ?? [])).get(hdrId)!;
  // Member name → the classes declaring it, repo-wide. A call `x.Get()` carries no
  // receiver type, so a member link is made only when ONE class declares the name:
  // linking `Get` / `IsNull` / `sort` picked the wrong class in ~1 of 6 sampled edges
  // (bitcoin + duckdb), while every sampled unique-name member link was right.
  let cppMemberClasses: Map<string, string | null> | undefined;
  const cppMemberUnique = (name: string, cls: string | undefined): boolean => {
    if (!cppMemberClasses) {
      cppMemberClasses = new Map();
      for (const f of allFiles.values()) {
        for (const [q, member] of f.cppDeclarations ?? []) {
          if (member !== 1) continue;
          const segs = q.split('::');
          const k = segs.at(-1)!, c = segs.at(-2) ?? '';
          const prev = cppMemberClasses.get(k);
          cppMemberClasses.set(k, prev === undefined || prev === c ? c : null);
        }
      }
    }
    return cls !== undefined && cppMemberClasses.get(name) === cls;
  };

  return (files: IndexedFile[]): SymbolEdge[] => {
  const edges: SymbolEdge[] = [];

  for (const file of files) {
    const importedFileIds = outEdges.get(file.id) ?? [];

    for (const sym of file.symbols) {
      // exports: file → symbol
      if (sym.isExported) {
        edges.push({ from: file.id, to: sym.id, type: 'exports' });
      }

      // calls: resolve bare name → qualified id where possible
      for (const callSite of sym.calls) {
        const callee = callSite.name;
        const line = callSite.line;
        // Already qualified (intra-file resolution in ts-parser produces "fileId#name")
        if (callee.includes('#')) {
          edges.push({ from: sym.id, to: callee, type: 'calls', line });
          continue;
        }
        // Try to resolve against imported files.
        // Pass 1: direct export match (TS/JS, anything that exports bare names).
        let resolved: string | null = null;
        for (const importedId of importedFileIds) {
          if (exportsByFile.get(importedId)?.has(callee)) {
            resolved = `${importedId}#${callee}`;
            break;
          }
        }
        // Pass 2: suffix match against qualified exports (Java/Ruby). Only resolve
        // if exactly one imported file's suffix index contains this callee — else
        // we'd be guessing.
        if (!resolved) {
          let matchFile: string | null = null;
          let matchFull: string | null = null;
          let multiple = false;
          for (const importedId of importedFileIds) {
            const full = suffixIndexByFile.get(importedId)?.get(callee);
            if (full) {
              if (matchFile) { multiple = true; break; }
              matchFile = importedId;
              matchFull = full;
            }
          }
          if (matchFile && matchFull && !multiple) {
            resolved = `${matchFile}#${matchFull}`;
          }
        }
        // Pass 3 (C++): the callee is declared in an included header and defined in a
        // .cpp. Every declaration reached must map to the same definition.
        if (!resolved && inEdges && file.language === 'cpp') {
          let def: string | null = null;
          let conflict = false;
          for (const importedId of importedFileIds) {
            const hdr = allFiles.get(importedId);
            const decls = hdr?.cppDeclarations ? cppDeclsNamed(hdr, callee) : undefined;
            if (!hdr || !decls) continue;
            for (const [q, member] of decls) {
              if (member === 1 && !cppMemberUnique(callee, q.split('::').at(-2))) continue;
              const key = `${hdr.id}\0${q}\0${member}`;
              let d = cppDefMemo.get(key);
              if (d === undefined) cppDefMemo.set(key, d = cppDefinitionOf(hdr, q, member === 1, cppDefsNamed, includersOf));
              if (!d) continue;
              if (def && def !== d) conflict = true;
              def = d;
            }
          }
          if (def && !conflict && def.slice(0, def.indexOf('#')) !== file.id) resolved = def;
        }
        // A2: drop unresolvable bare-name 'calls' edges. They're noise — query-time
        // lookups always use qualified `fileId#name` ids, so bare-name targets
        // never match and just bloat the symInEdges reverse-adjacency map.
        // 'extends' / 'implements' bare-name edges are kept (queryable by class name).
        if (resolved) {
          edges.push({ from: sym.id, to: resolved, type: 'calls', line });
        }
      }

      // extends / implements
      if (sym.extendsName) {
        edges.push({ from: sym.id, to: sym.extendsName, type: 'extends' });
      }
      for (const iface of sym.implementsNames) {
        edges.push({ from: sym.id, to: iface, type: 'implements' });
      }
    }
  }

  return edges;
  };
}
