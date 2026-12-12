import { readFileSync } from 'node:fs';
import type { CodebaseIndex, IndexedFile, SymbolNode } from '../types.js';
import {
  extractContentTokens,
  deriveRelatedFiles,
  deriveNameEchoFiles,
  RELATED_FILES_CAP,
  type RelatedFile,
} from '../indexer/content-tokens.js';
import { buildRichPage } from './find.js';
import { importEdgesFrom, lazyCallEdges, lazyContentTokens } from '../cache/index-db.js';
import {
  coChangePartnersFor,
  type CoChangeIndex,
  type CoChangePartner,
} from '../indexer/cochange.js';

// For a target file, find callers of its exported symbols via symbolEdges.
// Returns up to CALLERS_CAP unique caller files, each with up to a few example
// caller-symbol/line pairs.
const CALLERS_CAP = 12;
// `--view callers` on a god-file: most-called symbols listed up to these caps;
// the rest are named and reachable via --match.
const CALLERS_VIEW_SYMBOL_CAP = 25;
const CALLERS_VIEW_CHAR_BUDGET = 8000; // ~2k tokens of caller lines
const CALL_LINES_PER_CALLER_FILE = 3;
// Default (the full gs page): exported symbols, callers in OTHER files only.
// `--symbol` passes `symbolIds` (the requested symbols, exported or not — Python
// and Ruby methods are never "exported") and `includeSameFile` (QuerySet.filter
// → QuerySet._filter_or_exclude is often the only caller there is).
function buildCallersForFile(
  fileId: string,
  file: IndexedFile,
  index: CodebaseIndex,
  opts: { symbolIds?: ReadonlySet<string>; includeSameFile?: boolean } = {},
): { exportedSymbol: string; callers: string[] }[] {
  // Build a map: target symbolId → list of incoming calls (caller symbolId + line)
  const targetOf = (s: SymbolNode): boolean => (opts.symbolIds ? opts.symbolIds.has(s.id) : s.isExported);
  const exportedIds = new Set(file.symbols.filter(targetOf).map(s => s.id));
  if (exportedIds.size === 0) return [];

  // exportedSymbolId → caller fileId → [caller info]
  const callsTo = new Map<string, Map<string, { symbolName: string; line?: number }[]>>();

  const symInfo = symbolLookup(index);
  for (const edge of lazyCallEdges(index)?.into(fileId) ?? index.symbolEdges) {
    if (edge.type !== 'calls') continue;
    if (!exportedIds.has(edge.to)) continue;

    const fromInfo = symInfo(edge.from);
    // Skip self-references inside the target file (unless asked for) and recursion
    if (edge.from === edge.to) continue;
    if (!opts.includeSameFile && fromInfo?.file === file.relativePath) continue;
    const callerFile = fromInfo?.file;
    const callerName = fromInfo?.name ?? edge.from;
    if (!callerFile) continue;

    if (!callsTo.has(edge.to)) callsTo.set(edge.to, new Map());
    const perFile = callsTo.get(edge.to)!;
    if (!perFile.has(callerFile)) perFile.set(callerFile, []);
    perFile.get(callerFile)!.push({ symbolName: callerName, line: edge.line });
  }

  const out: { exportedSymbol: string; callers: string[] }[] = [];
  for (const sym of file.symbols) {
    if (!targetOf(sym)) continue;
    const perFile = callsTo.get(sym.id);
    if (!perFile || perFile.size === 0) continue;

    const callers: string[] = [];
    let truncated = 0;
    for (const [callerFile, callsList] of perFile) {
      if (callers.length >= CALLERS_CAP) {
        truncated += 1;
        continue;
      }
      // Same-file callers drop the path (the page header already names the file).
      const here = callerFile === file.relativePath;
      const samples = callsList.slice(0, CALL_LINES_PER_CALLER_FILE).map(c => {
        if (typeof c.line === 'number' && c.line > 0) {
          return here ? `L${c.line} (${c.symbolName})` : `${callerFile}:${c.line} (${c.symbolName})`;
        }
        return here ? `(${c.symbolName})` : `${callerFile} (${c.symbolName})`;
      });
      const extra = callsList.length - samples.length;
      callers.push(samples.join('; ') + (extra > 0 ? ` +${extra} more` : ''));
    }
    if (truncated > 0) callers.push(`[+${truncated} more caller files]`);
    out.push({ exportedSymbol: sym.name, callers });
  }
  return out;
}

// ============================================================================
// find — shares ONE engine across transports: buildRichPage. The MCP `find`
// tool and the CLI `find`/`gs index` reader both call it. Same query in, same
// page out, regardless of transport. Everything heavy (grep-recall + AST
// precision against the live root) lives in find.ts; this is a thin shim.
// ============================================================================
export async function handleFind(
  index: CodebaseIndex,
  params: { query?: string; domain_filter?: string },
): Promise<{ __rawText?: string; error?: string }> {
  const query = (params.query ?? params.domain_filter ?? "").trim();
  if (!query) {
    return {
      error: "query is required",
      __rawText:
        "Error: missing `query`. Pass the salient identifiers from the task, " +
        "e.g. \"ResourceInstance principaluser editable\".",
    };
  }
  return { __rawText: await buildRichPage(index, index.rootDir, query) };
}

// ============================================================================
// gs (drill-down: symbols + imports + importers + per-symbol callers)
// ============================================================================
type GsView = 'full' | 'symbols' | 'imports' | 'importers' | 'callers';

const IMPORTERS_LIST_CAP = 20;
const BODY_REF_IMPORTERS_CAP = 8;
// For huge files, show top-K symbols sorted by caller count first; the rest
// collapse into a tail. Avoids the 60-class wall-of-text problem.
const SYMBOLS_TOP_K = 15;
const SYMBOLS_HUGE_FILE_THRESHOLD = 20;
// Inline single caller when symbol has only 1; switch to newline-per-caller
// once a symbol has 2+ callers (otherwise the line balloons past 500 chars).
const CALLER_INLINE_MAX = 1;

function isTestPath(p: string): boolean {
  return p.startsWith('tests/') || p.startsWith('test/')
    || p.includes('/tests/') || p.includes('/test/')
    || /_tests?\.[a-z]+$/.test(p)
    || /\.tests?\.[a-z]+$/.test(p);
}

export function handleGetStructure(
  index: CodebaseIndex,
  params: {
    file_path: string;
    match?: string;
    view?: GsView;
    symbol?: string;
  },
  /** Keeper-derived "edited together" pairs. Absent (no keeper has run here,
   *  shallow clone, not a git repo) → the section is omitted entirely, never
   *  rendered as an empty list that would read as "nothing moves with this". */
  coChange?: CoChangeIndex | null,
): object {
  if (!params.file_path) {
    return { error: 'file_path is required' };
  }
  const fileEntry = findFileByPath(index, params.file_path);
  if (!fileEntry) {
    return { error: `File not found: ${params.file_path}` };
  }
  const [fileId, file] = fileEntry;

  // Grade-2 symbol-body delivery: `--symbol name1,name2` slices the named
  // method bodies straight from the indexed [startLine,endLine] range so the
  // agent gets them in ONE call instead of windowing a god-file at guessed
  // offsets (q22 read graph.py 8× hunting serialize/restore_state). Each slice
  // is followed by 1-line caller/callee POINTERS (not bodies) so the next hop
  // is one directed call away. This is the lever; grade-1 (the matched-symbol
  // line ranges in `find`) only pointed the agent at the offsets.
  if (params.symbol && params.symbol.trim()) {
    return renderSymbolSlice(index, fileId, file, params.symbol);
  }

  // Validate `view`: an invalid value (stale client, typo, or a hallucinated
  // name like "outline") would otherwise silently disable EVERY section and
  // return a header-only response, pushing the agent to grep. Fail open —
  // coerce to 'full' and surface a loud warning so the agent self-corrects.
  const VALID_VIEWS: readonly GsView[] = ['full', 'symbols', 'imports', 'importers', 'callers'];
  const requestedView = params.view;
  const viewIsInvalid = requestedView !== undefined && !VALID_VIEWS.includes(requestedView);
  const view: GsView = viewIsInvalid ? 'full' : (requestedView ?? 'full');
  const matchPredicate = compileMatchPredicate(params.match);
  const wantSymbols = view === 'full' || view === 'symbols';
  const wantImports = view === 'full' || view === 'imports';
  const wantImporters = view === 'full' || view === 'importers';
  const wantInlineCallers = view === 'full';
  const wantExpandedCallers = view === 'callers';

  // Pre-compute callers once if any caller view is on. The full page keeps
  // exported symbols + other-file callers (orientation; measured +6-30% if it
  // listed everything). `--view callers` is an explicit ask, so it gets every
  // symbol (Python/Ruby methods are never "exported") and same-file callers.
  let callersByName: Map<string, string[]> | null = null;
  if (wantInlineCallers || wantExpandedCallers) {
    const perSym = wantExpandedCallers
      ? buildCallersForFile(fileId, file, index, { symbolIds: new Set(file.symbols.map(s => s.id)), includeSameFile: true })
      : buildCallersForFile(fileId, file, index);
    callersByName = new Map();
    for (const entry of perSym) {
      callersByName.set(entry.exportedSymbol, entry.callers);
    }
  }

  // Build structured intermediate (single source of truth for both renderers).
  type SymOut = {
    name: string;
    displayName: string;
    indent: string;
    kind: string;
    startLine: number;
    endLine: number;
    extendsName?: string;
    implementsNames: string[];
    callers: string[];        // raw caller strings, may be empty
    callerFileCount: number;  // for sorting
  };

  let symbolsOut: SymOut[] = [];
  let totalSymbolCount = 0;
  let filteredSymbolCount = 0;
  let truncatedSymbolCount = 0;
  let matchMissedSymbols = false;

  if (wantSymbols) {
    const baseFiltered = file.symbols
      .filter(s => s.isExported || s.kind === 'class' || s.kind === 'function' || s.kind === 'method')
      .slice()
      .sort((a, b) => a.startLine - b.startLine);
    totalSymbolCount = baseFiltered.length;

    let filtered = matchPredicate
      ? baseFiltered.filter(s => matchPredicate(s.name))
      : baseFiltered;
    // Match-miss auto-fallback: a "0 symbols match" result's only possible
    // follow-up is re-calling without the filter (a measured wasted call).
    // Return the full view instead, flagged via matchMissedSymbols.
    if (matchPredicate && filtered.length === 0 && baseFiltered.length > 0) {
      // The fix: before falling back to the full symbol MENU (which the agent
      // ignores, then re-reads the whole file — jmri Q1), try mapping the match
      // terms to their enclosing method bodies. Same machinery the `--symbol`
      // miss uses. Returns null (→ menu) when the toggle is off or nothing hits.
      if (params.match) {
        try {
          const allLines = readFileSync(file.path, 'utf-8').split('\n');
          const methodMatch = renderEnclosingMethodMatch(file, params.match, allLines);
          if (methodMatch) return methodMatch;
        } catch { /* unreadable — fall through to the menu */ }
      }
      filtered = baseFiltered;
      matchMissedSymbols = true;
    }
    filteredSymbolCount = filtered.length;

    // Compute display names + parent class indent (preserves source-order
    // tree structure before any reorder).
    let lastClassName: string | null = null;
    const annotated: SymOut[] = filtered.map(s => {
      let displayName = s.name;
      let indent = '';
      if (lastClassName && s.name.startsWith(lastClassName + '.')) {
        displayName = s.name.slice(lastClassName.length + 1);
        indent = '  ';
      } else if (s.kind === 'class') {
        lastClassName = s.name;
      }
      const callers = callersByName?.get(s.name) ?? [];
      return {
        name: s.name,
        displayName,
        indent,
        kind: s.kind,
        startLine: s.startLine,
        endLine: s.endLine,
        extendsName: s.extendsName,
        implementsNames: s.implementsNames,
        callers,
        callerFileCount: callers.length,
      };
    });

    // For full view of huge files (no match filter), reorder by caller count
    // desc so most-used symbols surface first; then truncate to top-K with a
    // summary tail. With a match filter we honour the filter exactly — agent
    // is steering, not browsing.
    if (
      view === 'full' &&
      (!matchPredicate || matchMissedSymbols) &&
      annotated.length > SYMBOLS_HUGE_FILE_THRESHOLD
    ) {
      const sorted = annotated.slice().sort((a, b) => {
        if (b.callerFileCount !== a.callerFileCount) {
          return b.callerFileCount - a.callerFileCount;
        }
        return a.startLine - b.startLine;
      });
      // After reorder, parent-class indent is no longer meaningful (siblings
      // are scattered), so show the full qualified name and drop indent.
      symbolsOut = sorted.slice(0, SYMBOLS_TOP_K).map(s => ({
        ...s,
        displayName: s.name,
        indent: '',
      }));
      truncatedSymbolCount = sorted.length - symbolsOut.length;
    } else {
      symbolsOut = annotated;
    }
  }

  // Build imports list
  let importsOut: string[] = [];
  let totalImportCount = 0;
  if (wantImports) {
    const internalImports = [...new Set(
      importEdgesFrom(index, fileId)
        .map(e => index.files.get(e.to)?.relativePath)
        .filter((p): p is string => !!p)
    )];
    totalImportCount = internalImports.length;
    importsOut = matchPredicate
      ? internalImports.filter(p => matchPredicate(p))
      : internalImports;
  }

  // Build importers list
  let importersShown: string[] = [];
  let importersFiltered = 0;
  let importersExtra = 0;
  let totalImporterCount = 0;
  let bodyRefImporters: string[] = [];
  let bodyRefTotal = 0;
  if (wantImporters) {
    const allImporters = buildAllImporters(fileId, index);
    totalImporterCount = allImporters.length;
    const filteredImporters = matchPredicate
      ? allImporters.filter(p => matchPredicate(p))
      : allImporters;
    importersFiltered = filteredImporters.length;
    importersShown = filteredImporters.slice(0, IMPORTERS_LIST_CAP);
    importersExtra = filteredImporters.length - importersShown.length;

    // Body-reference filter: with `match`, the filename filter alone hides the
    // files an agent actually wants — files that *reference* the matched
    // symbol but don't carry it in their path (q16: admin.py registers
    // models.SpatialView via attribute access; not a call edge, filename
    // doesn't match → invisible, and the agent reconstructed this set with 25
    // greps). Scan is REPO-WIDE, not importer-scoped: the cross-language
    // use-sites this section exists for (a JS file referencing a Python
    // symbol) import nothing from the target file, so an importer-only scan
    // misses them — and only a repo-wide scan makes the rendered
    // exhaustiveness claim true (q16 run-3: the agent held "body-refs =
    // admin.py + graph.py" at call 11 and still spent 20 calls hunting a JS
    // frontend that doesn't exist, because nothing said the list was
    // complete). Shape-gated tokens only, so single-word terms find nothing —
    // the section is omitted, never rendered as a misleading "0".
    if (matchPredicate) {
      const alreadyShown = new Set(importersShown);
      const allTokens = lazyContentTokens(index, matchPredicate.substrings)
        ?? (function* () { for (const [p, f] of index.files) if (f.contentTokens) yield [p, f.contentTokens] as const; })();
      for (const [p, toks] of allTokens) {
        if (p === fileId || alreadyShown.has(p)) continue;
        for (const k of Object.keys(toks)) {
          if (matchPredicate(k)) { bodyRefImporters.push(p); break; }
        }
      }
      bodyRefTotal = bodyRefImporters.length;
      // Source files first — tests are verification, not mechanism.
      bodyRefImporters = [
        ...bodyRefImporters.filter(p => !isTestPath(p)),
        ...bodyRefImporters.filter(isTestPath),
      ].slice(0, BODY_REF_IMPORTERS_CAP);
    }
  }

  // Related files via the content-token channel (full view only). When the
  // agent passed `match`, scope the source tokens to the matched symbols'
  // line ranges — the match param is the agent's stated intent, and the echo
  // lands at the attend-moment (the call right before the region gets Read).
  // Dedupe is against what THIS payload renders (importsOut/importersShown),
  // not the raw edge set — a god-file's truncated importer list can hide a
  // file that the edge set technically contains.
  // Edited-together (git history channel). Rendered in EVERY view, not just
  // full: it was full-only at first, and the very first real session to reach
  // for it asked `gs models.py --match spatialview --view symbols` — the
  // narrow view our own guidance advertises as load-bearing — so the section
  // was structurally unreachable at the one moment it was wanted. A narrow
  // view means "show me less of this file", not "hide the channel that says
  // which OTHER file an edit here forgets".
  //
  // The exclusion set comes from the import graph itself (outEdges/inEdges),
  // NOT from whichever lists this view happens to render. Two reasons: the
  // heading claims these pairs are "NOT an import or call edge", which is only
  // true if every graph neighbour is excluded — in `--view symbols` nothing
  // populates importsOut/importersShown, so a plain importer would have been
  // printed here under a false heading; and in full view the old set excluded
  // only the *shown* importers, so a god-file's truncated list let an importer
  // past the same guard. bodyRefImporters stays in as a same-page dedup.
  //
  // Computed BEFORE Related so its picks can be excluded there too — the two
  // channels overlap (a file that co-ships often tends to share vocabulary),
  // and the same path printed under two headings spends budget twice.
  const coChangeOut: CoChangePartner[] = coChangePartnersFor(
    coChange ?? null,
    fileId,
    new Set<string>([
      fileId,
      ...(index.outEdges.get(fileId) ?? []),
      ...(index.inEdges.get(fileId) ?? []),
      ...bodyRefImporters,
    ]),
  );

  // Related, like Edited together, renders in EVERY view. Both answer "which
  // OTHER file does this connect to", and a narrow view is a request for less
  // of THIS file, not for fewer channels — asking for `--view symbols` on a
  // god-file is exactly when the name-reference neighbours matter most.
  //
  // Same exclusion rule as co-change, and for the same reason: the heading
  // promises "no import edge", which is only true if every graph neighbour is
  // excluded. importsOut/importersShown are empty in a narrow view and capped
  // in the full one, so they cannot be the source of that guarantee.
  let relatedOut: RelatedFile[] = [];
  {
    const excludeIds = new Set<string>([
      fileId,
      ...(index.outEdges.get(fileId) ?? []),
      ...(index.inEdges.get(fileId) ?? []),
      ...bodyRefImporters,
      ...coChangeOut.map(c => c.path),
    ]);
    let sourceTokens = file.contentTokens;
    if (matchPredicate && !matchMissedSymbols && symbolsOut.length > 0 && index.contentTokenPostings.size > 0) {
      try {
        const allLines = readFileSync(file.path, 'utf-8').split('\n');
        const parts: string[] = [];
        let taken = 0;
        for (const s of symbolsOut) {
          parts.push(allLines.slice(s.startLine - 1, s.endLine).join('\n'));
          taken += s.endLine - s.startLine + 1;
          if (taken > 3000) break;
        }
        sourceTokens = extractContentTokens(parts.join('\n'), fileId) ?? sourceTokens;
      } catch { /* unreadable — fall back to file-level tokens */ }
    }
    if (sourceTokens && index.contentTokenPostings.size > 0) {
      relatedOut = deriveRelatedFiles(fileId, sourceTokens, index, excludeIds);
    }
    // Name-echo: filenames matching the agent's match terms (df-gated,
    // separator-insensitive). Regex specs are skipped — terms only.
    if (params.match && relatedOut.length < RELATED_FILES_CAP) {
      const spec = params.match.trim();
      if (!(spec.length >= 2 && spec.startsWith('/') && spec.endsWith('/'))) {
        const terms = spec.split('|').map(s => s.trim()).filter(s => s.length > 0);
        const echoExclude = new Set([...excludeIds, ...relatedOut.map(r => r.fileId)]);
        relatedOut = [
          ...relatedOut,
          ...deriveNameEchoFiles(terms, index, echoExclude),
        ].slice(0, RELATED_FILES_CAP);
      }
    }
  }

  // Render text.
  const lines: string[] = [`${file.relativePath} (${file.lineCount} lines, importedBy: ${file.importedByCount})`];
  if (viewIsInvalid) {
    lines.push(`[note: view "${String(requestedView)}" is not valid — showing full view. Valid views: ${VALID_VIEWS.join(', ')}.]`);
  }

  if (wantSymbols) {
    if (symbolsOut.length > 0) {
      lines.push('');
      if (matchMissedSymbols) {
        lines.push(`[0 of ${totalSymbolCount} symbols match "${params.match}" — showing all symbols instead:]`);
      }
      lines.push('Symbols:');
      for (const s of symbolsOut) {
        const range = s.startLine === s.endLine ? `[L${s.startLine}]` : `[L${s.startLine}-${s.endLine}]`;
        let line = `${s.indent}${s.kind} ${s.displayName} ${range}`;
        if (s.extendsName) line += ` extends ${s.extendsName}`;
        if (s.implementsNames.length > 0) line += ` implements ${s.implementsNames.join(', ')}`;
        // Inline single caller; newline-per-caller block when ≥2.
        if (wantInlineCallers && s.callers.length > 0) {
          if (s.callers.length <= CALLER_INLINE_MAX) {
            line += `  ← ${s.callers[0]}`;
            lines.push(line);
          } else {
            lines.push(line);
            for (const c of s.callers) {
              lines.push(`${s.indent}    ← ${c}`);
            }
          }
        } else {
          lines.push(line);
        }
      }
      if (truncatedSymbolCount > 0) {
        lines.push(`[+${truncatedSymbolCount} more symbols — pass \`match\` to filter, or \`view: "symbols"\` for full list without callers]`);
      }
    } else if (matchPredicate && totalSymbolCount > 0) {
      lines.push('');
      lines.push(`Symbols: 0 of ${totalSymbolCount} match "${params.match}".`);
    }
  }

  // Expanded callers section (view: 'callers' only)
  if (wantExpandedCallers && callersByName) {
    let totalSyms = 0;
    let shownSyms = 0;
    lines.push('');
    lines.push('Callers (per symbol; same-file callers shown as L<line>):');
    const matched: [string, string[]][] = [];
    for (const [symName, callers] of callersByName) {
      totalSyms++;
      if (matchPredicate && !matchPredicate(symName)) continue;
      matched.push([symName, callers]);
    }
    // God-files: most-called symbols first (caller-file count, then source order),
    // until a symbol cap or a size budget is hit, so one explicit callers call
    // stays bounded (Kafka QueryResult.java was ~9k tokens: 12 caller files per
    // symbol, long paths). The rest are named; --match reaches them.
    const ranked = matched.map((m, i) => ({ m, i, n: m[1].length }))
      .sort((a, b) => b.n - a.n || a.i - b.i)
      .map(x => x.m);
    const shown: [string, string[]][] = [];
    let chars = 0;
    for (const entry of ranked) {
      if (shown.length >= CALLERS_VIEW_SYMBOL_CAP) break;
      const size = entry[0].length + entry[1].reduce((a, c) => a + c.length + 5, 3);
      if (shown.length > 0 && chars + size > CALLERS_VIEW_CHAR_BUDGET) break;
      shown.push(entry);
      chars += size;
    }
    for (const [symName, callers] of shown) {
      shownSyms++;
      lines.push(`  ${symName}:`);
      for (const c of callers) lines.push(`    ${c}`);
    }
    if (matched.length > shown.length) {
      const rest = matched.filter(m => !shown.includes(m)).map(m => m[0]);
      lines.push(`  … [+${rest.length} more symbols with callers: ${rest.slice(0, 20).join(', ')}${rest.length > 20 ? ', …' : ''} — narrow with \`--match\`]`);
    }
    if (totalSyms === 0) {
      lines.push('  (no symbol-level callers indexed — no resolvable call sites, or no callers exist)');
    } else if (matchPredicate && shownSyms === 0) {
      lines.push(`  (0 of ${totalSyms} symbols with callers match "${params.match}")`);
    }
  }

  // Imports
  if (wantImports) {
    const IMPORTS_LIST_THRESHOLD = 15;
    if (importsOut.length > 0) {
      lines.push('');
      if (importsOut.length <= IMPORTS_LIST_THRESHOLD || matchPredicate) {
        lines.push('Imports:');
        for (const p of importsOut) lines.push(p);
      } else {
        lines.push(`Imports: ${importsOut.length} internal files — pass \`match\` to scope this list (substring or /regex/).`);
      }
    } else if (matchPredicate && totalImportCount > 0) {
      lines.push('');
      lines.push(`Imports: 0 of ${totalImportCount} match "${params.match}".`);
    }
  }

  // Importers — section by test/source when both groups present so the agent
  // has a labeled attention slot for test files (they're verification, not
  // peer call sites; agent triages them differently if labeled).
  if (wantImporters) {
    if (importersFiltered > 0) {
      const testImporters = importersShown.filter(isTestPath);
      const sourceImporters = importersShown.filter(p => !isTestPath(p));
      lines.push('');
      lines.push(`Importers (${importersFiltered}${importersExtra > 0 ? `, showing ${importersShown.length}` : ''}):`);
      if (testImporters.length > 0 && sourceImporters.length > 0) {
        lines.push(`  Source (${sourceImporters.length}):`);
        for (const p of sourceImporters) lines.push(`    ${p}`);
        lines.push(`  Tests (${testImporters.length}):`);
        for (const p of testImporters) lines.push(`    ${p}`);
      } else {
        for (const p of importersShown) lines.push(p);
      }
      if (importersExtra > 0) lines.push(`[+${importersExtra} more — narrow with \`match\`]`);
    } else if (matchPredicate && totalImporterCount > 0) {
      lines.push('');
      lines.push(`Importers: 0 of ${totalImporterCount} match "${params.match}" by filename.`);
    }
    // Body references: the grep-replacement answer to "who uses <match>" —
    // files whose CONTENT references the matched term even though their
    // filename doesn't. Repo-wide scan, so the closing exhaustiveness line is
    // a true claim: absence here = no other indexed file names the term.
    if (bodyRefImporters.length > 0) {
      lines.push('');
      lines.push(`Files referencing "${params.match}" in content (${bodyRefTotal}${bodyRefTotal > bodyRefImporters.length ? `, showing ${bodyRefImporters.length}` : ''}) — use-sites the lists above miss:`);
      for (const p of bodyRefImporters) lines.push(`  ${p}`);
      if (bodyRefTotal > bodyRefImporters.length) {
        lines.push(`  The count (${bodyRefTotal}) is exhaustive over indexed file content — exactly that many files reference "${params.match}" as a named identifier; the list is truncated, narrow \`match\` to see the rest. Do not grep to re-verify.`);
      } else {
        lines.push(`  This list is exhaustive over indexed file content: no other file references "${params.match}" as a named identifier. Do not grep to re-verify, and do not hunt for use-sites in other subsystems.`);
      }
    }
  }

  // Edited together (git-history channel). Deliberately worded as a HABIT, not
  // a dependency: there is no edge here, and an agent that reads it as one will
  // go looking for an import that doesn't exist. The "N of M commits" is the
  // evidence, shown so a weak pairing is visibly weak rather than presented
  // with the same authority as a call edge.
  if (coChangeOut.length > 0) {
    lines.push('');
    lines.push('Edited together (changed in the same commits — a habit in this repo\'s history, NOT an import or call edge, hence these files are likely related):');
    for (const c of coChangeOut) {
      const share = c.outOf > 0 ? ` — changed together in ${c.shared} of this file's ${c.outOf} commits` : ` — changed together in ${c.shared} commits`;
      lines.push(`  ${c.path}${share}`);
    }
    lines.push('  Often the piece an edit here forgets: a sibling implementation, a test, or a cross-language counterpart with no code link. Open one before assuming this file is self-contained.');
  }

  // Related (content-token channel)
  if (relatedOut.length > 0) {
    lines.push('');
    lines.push('Related (shares rare tokens, no import edge — name-reference relations the import graph cannot see):');
    for (const r of relatedOut) {
      if (r.viaName) {
        lines.push(`  ${r.fileId} — filename matches "${r.viaName}"`);
      } else {
        const ids = [r.fileId, ...(r.alsoFileIds ?? [])];
        const names = ids.slice(0, 2).join(', ') + (ids.length > 2 ? ` +${ids.length - 2}` : '');
        const shown = r.tokens.slice(0, 3).map(t => `\`${t}\``).join(', ');
        const extra = r.tokens.length - 3;
        lines.push(`  ${names} — shares ${shown}${extra > 0 ? ` +${extra}` : ''}`);
      }
    }
  }

  // Next-step pointer (only when there's something useful to say)
  const nextHint = computeNextHint({
    hasMatch: !!matchPredicate,
    wantSymbols,
    filteredSymbolCount,
    totalSymbolCount,
  });
  if (nextHint) {
    lines.push('');
    lines.push(nextHint);
  }

  return { __rawText: lines.join('\n') };
}

// Grade-2 caps. Bodies are the expensive payload, so bound them; pointers are
// cheap so they stay generous.
const SLICE_SYMBOL_CAP = 4;      // distinct symbols sliced in one call
const SLICE_LINE_BUDGET = 450;   // total body lines across all slices
const SLICE_CALLEE_CAP = 10;     // callee pointers per symbol

// Resolve requested symbol name(s) → SymbolNodes in `file`, tiered so a bare
// last-segment like `serialize` lands on `Graph.serialize` and never on the
// substring lookalike `serialized_graph`. Tiers, first non-empty wins per name:
//   1. exact full name (`Graph.serialize`)        2. exact last segment (`serialize`)
//   3. case-insensitive substring (last resort, e.g. a typo or partial recall)
function resolveSliceSymbols(file: IndexedFile, spec: string): SymbolNode[] {
  const names = spec.split(/[,|]/).map(s => s.trim()).filter(Boolean);
  const picked = new Map<string, SymbolNode>(); // by symbol id, dedupe
  for (const q of names) {
    const ql = q.toLowerCase();
    const exact = file.symbols.filter(s => s.name.toLowerCase() === ql);
    const lastSeg = exact.length ? exact
      : file.symbols.filter(s => s.name.toLowerCase().split(/\.|::/).pop() === ql); // Java `Cls.m`, C++/Rust `Cls::m`
    const tier = lastSeg.length ? lastSeg
      : file.symbols.filter(s => s.name.toLowerCase().includes(ql));
    for (const s of tier) picked.set(s.id, s);
  }
  return [...picked.values()].sort((a, b) => a.startLine - b.startLine);
}

// In-tool grep fallback for `--symbol` when no declared symbol matches: locate
// the token(s) in the file body and return the matching line regions with
// context, so the agent never shells out to grep. Caps keep it byte-light.
const CONTENT_CONTEXT = 2;     // context lines each side of a match
const CONTENT_REGION_CAP = 8;  // distinct regions returned
const CONTENT_LINE_CAP = 70;   // total lines returned
function renderContentMatch(file: IndexedFile, spec: string, allLines: string[]): object {
  const terms = spec.split(/[,|]/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const hitLines: number[] = []; // 0-based
  for (let i = 0; i < allLines.length; i++) {
    const low = allLines[i].toLowerCase();
    if (terms.some(t => low.includes(t))) hitLines.push(i);
  }
  if (hitLines.length === 0) {
    const avail = file.symbols
      .filter(s => s.isExported || s.kind === 'class' || s.kind === 'function' || s.kind === 'method')
      .slice(0, 25).map(s => s.name).join(', ');
    return {
      __rawText: `${file.relativePath}: no symbol named "${spec}", and the token does not appear in this file's content either.\n` +
        (avail ? `Declared symbols here: ${avail}${file.symbols.length > 25 ? ', …' : ''}` : 'No top-level symbols indexed in this file.') +
        '\nThe identifier is not in this file — check the file path, or the value may be injected at runtime from elsewhere.',
      error: `no symbol or content match for "${spec}"`,
    };
  }
  // Merge nearby hits into regions.
  const regions: Array<[number, number]> = [];
  for (const ln of hitLines) {
    const start = Math.max(0, ln - CONTENT_CONTEXT);
    const end = Math.min(allLines.length - 1, ln + CONTENT_CONTEXT);
    const last = regions[regions.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else regions.push([start, end]);
  }
  const lines: string[] = [
    `${file.relativePath} (${file.lineCount} lines) — no declared symbol matches "${spec}"; showing ${hitLines.length} content match${hitLines.length === 1 ? '' : 'es'} (in-tool grep, so you don't have to):`,
  ];
  let shown = 0;
  let r = 0;
  for (const [start, end] of regions) {
    if (r >= CONTENT_REGION_CAP || shown >= CONTENT_LINE_CAP) {
      lines.push(`   … [+${regions.length - r} more match regions — narrow \`--symbol\` or read the file]`);
      break;
    }
    r++;
    lines.push('');
    for (let i = start; i <= end && shown < CONTENT_LINE_CAP; i++) {
      lines.push(`${String(i + 1).padStart(5)}  ${allLines[i]}`);
      shown++;
    }
  }
  lines.push('');
  lines.push('These are content matches, not a declared symbol — the token has no static definition here (often runtime/template-injected). Grepping this file again returns these same lines; you already have them.');
  // STOP-GUESSING menu: a wrong `--symbol` guess still produces content hits (the word appears
  // somewhere in the body), which reads as "productive" and invites re-guessing OTHER names — the
  // #1 wasted-call pattern (q21: 3 serial gs on one file guessing upload/unzip/write_zip_file…,
  // none of which are methods). Surface the file's ACTUAL declared symbols so the next call picks a
  // real one instead of guessing again. Same menu the no-hit branch already shows.
  const menu = file.symbols
    .filter(s => s.isExported || s.kind === 'class' || s.kind === 'function' || s.kind === 'method')
    .slice(0, 25).map(s => s.name);
  if (menu.length) {
    lines.push('');
    lines.push(`"${spec}" is NOT a declared symbol here. This file's methods are: ${menu.join(', ')}${file.symbols.length > 25 ? ', …' : ''}`);
    lines.push(`These are the file's only declared symbols — a name that isn't listed has no body to slice. Is the name you need in this list? If yes, pass it; if not, the token is runtime/template text — Read the file rather than guessing another \`--symbol\`.`);
  }
  return { __rawText: lines.join('\n') };
}

// ── In-body grep → ENCLOSING METHOD (the gs-trace-cost fix) ─────────────────
// When neither a declared symbol (`--symbol`) nor a symbol-name filter
// (`--match`) hits, the agent's intent was almost always "show me the body that
// mentions these terms". The old answers were both wrong: `--symbol` miss dumped
// raw ±2-line regions; `--match` miss dumped the full symbol MENU (which the
// agent then ignored, re-reading ~950 lines — jmri Q1). This maps each body hit
// to its INNERMOST enclosing symbol via [startLine,endLine] ranges and returns
// those METHOD bodies, ranked by how many distinct terms each covers — the
// meaningful unit, not a line window and not a menu.
const METHOD_MATCH_SYMBOL_CAP = 4;    // distinct enclosing methods sliced
const METHOD_MATCH_LINE_BUDGET = 240; // total body lines across all method slices
const METHOD_MATCH_ORPHAN_CAP = 6;    // raw context lines for module-level hits
// Returns null when the spec is a /regex/ or no body line matches — caller then
// falls back to the existing menu / raw-region behavior.
function renderEnclosingMethodMatch(
  file: IndexedFile,
  spec: string,
  allLines: string[],
): object | null {
  const trimmed = spec.trim();
  // Regex specs aren't word-splittable into terms; leave them to the old path.
  if (trimmed.length >= 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) return null;
  const terms = trimmed.split(/[\s,|]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if (terms.length === 0) return null;

  // hit line (1-based) → set of distinct terms found on it
  const hitTermsByLine = new Map<number, Set<string>>();
  for (let i = 0; i < allLines.length; i++) {
    const low = allLines[i].toLowerCase();
    const matched = terms.filter(t => low.includes(t));
    if (matched.length) hitTermsByLine.set(i + 1, new Set(matched));
  }
  if (hitTermsByLine.size === 0) return null;

  const candidates = file.symbols.filter(s =>
    s.isExported || s.kind === 'class' || s.kind === 'function' || s.kind === 'method');

  // Map each hit to its innermost enclosing symbol (smallest containing range);
  // aggregate distinct terms per symbol. Hits inside no symbol = module-level.
  type Agg = { sym: SymbolNode; terms: Set<string> };
  const bySym = new Map<string, Agg>();
  const orphanLines: number[] = [];
  for (const [line, matchedTerms] of hitTermsByLine) {
    let best: SymbolNode | null = null;
    for (const s of candidates) {
      if (s.startLine <= line && line <= s.endLine) {
        if (!best || (s.endLine - s.startLine) < (best.endLine - best.startLine)) best = s;
      }
    }
    if (!best) { orphanLines.push(line); continue; }
    let agg = bySym.get(best.id);
    if (!agg) { agg = { sym: best, terms: new Set() }; bySym.set(best.id, agg); }
    for (const t of matchedTerms) agg.terms.add(t);
  }
  if (bySym.size === 0 && orphanLines.length === 0) return null;

  // Rank methods by distinct-term coverage desc, then source order.
  const ranked = [...bySym.values()].sort((a, b) =>
    b.terms.size !== a.terms.size ? b.terms.size - a.terms.size : a.sym.startLine - b.sym.startLine);

  const lines: string[] = [
    `${file.relativePath} (${file.lineCount} lines) — no declared symbol matches "${spec}"; ` +
    `${hitTermsByLine.size} content match${hitTermsByLine.size === 1 ? '' : 'es'}` +
    (ranked.length ? ` in ${ranked.length} method${ranked.length === 1 ? '' : 's'}` : '') +
    ` (in-tool grep → method body, so you don't have to):`,
  ];

  let spent = 0;
  let shownSyms = 0;
  for (const agg of ranked) {
    if (shownSyms >= METHOD_MATCH_SYMBOL_CAP || spent >= METHOD_MATCH_LINE_BUDGET) {
      const rest = ranked.slice(shownSyms).map(a => a.sym.name).join(', ');
      lines.push('');
      lines.push(`   … [+${ranked.length - shownSyms} more matching method${ranked.length - shownSyms === 1 ? '' : 's'}: ${rest} — re-call \`--symbol <name>\` for one]`);
      break;
    }
    shownSyms++;
    const s = agg.sym;
    lines.push('');
    lines.push(`━━ ${s.kind} ${s.name} [L${s.startLine}-${s.endLine}] — matches ${agg.terms.size}/${terms.length} terms: ${[...agg.terms].join(', ')} ━━`);
    const want = s.endLine - s.startLine + 1;
    const take = Math.min(want, Math.max(0, METHOD_MATCH_LINE_BUDGET - spent));
    for (let i = s.startLine; i < s.startLine + take && i <= allLines.length; i++) {
      lines.push(`${String(i).padStart(5)}  ${allLines[i - 1]}`);
    }
    if (take < want) lines.push(`   … [+${want - take} more lines — re-call \`--symbol ${s.name}\` for the full body]`);
    spent += take;
  }

  // Module-level hits (no enclosing method): a short raw-context tail so an
  // import/constant/decorator match isn't silently dropped.
  if (orphanLines.length > 0) {
    lines.push('');
    lines.push(`Also matched outside any method (module level):`);
    let shown = 0;
    for (const ln of orphanLines) {
      if (shown >= METHOD_MATCH_ORPHAN_CAP) {
        lines.push(`   … [+${orphanLines.length - shown} more module-level match lines]`);
        break;
      }
      lines.push(`${String(ln).padStart(5)}  ${allLines[ln - 1]}`);
      shown++;
    }
  }

  lines.push('');
  lines.push('These are the methods whose bodies contain the term(s); grepping this file returns the same lines you already have. Follow up with `--symbol <name>` for a full body.');
  return { __rawText: lines.join('\n') };
}

function renderSymbolSlice(
  index: CodebaseIndex,
  fileId: string,
  file: IndexedFile,
  spec: string,
): object {
  const wanted = resolveSliceSymbols(file, spec);

  let allLines: string[];
  try {
    allLines = readFileSync(file.path, 'utf-8').split('\n');
  } catch (e) {
    return { error: `could not read ${file.relativePath}: ${e}` };
  }

  // No declared symbol matched — fall back to a CONTENT match (in-tool grep):
  // return the body lines where the requested token(s) live, with context. This
  // is the answer for tokens that have no static symbol (runtime/template-
  // injected data like `arches.termSearchTypes`, string keys, config values) —
  // so the agent gets the body text from the SAME call instead of shelling out
  // to grep and guessing spellings (q19's 5 empty greps).
  if (wanted.length === 0) {
    const methodMatch = renderEnclosingMethodMatch(file, spec, allLines);
    return methodMatch ?? renderContentMatch(file, spec, allLines);
  }

  // Caller pointers: the file-level builder, scoped to the requested symbols
  // (exported or not) and including callers in this same file.
  const callersByName = new Map<string, string[]>();
  const sliceIds = new Set(wanted.slice(0, SLICE_SYMBOL_CAP).map(s => s.id));
  for (const entry of buildCallersForFile(fileId, file, index, { symbolIds: sliceIds, includeSameFile: true })) {
    callersByName.set(entry.exportedSymbol, entry.callers);
  }
  // Callee pointers: resolve this symbol's outgoing calls edges → target location.
  const symInfo = symbolLookup(index);
  const outgoing = lazyCallEdges(index)?.from(fileId) ?? index.symbolEdges;
  const calleesOf = (symId: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const edge of outgoing) {
      if (edge.type !== 'calls' || edge.from !== symId) continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      const meta = symInfo(edge.to);
      if (!meta) continue;
      const loc = meta.loc;
      // Same-file callees drop the path (the page header already names the file).
      out.push(loc
        ? (loc.rel === file.relativePath
          ? `${meta.name} [L${loc.start}-${loc.end}]`
          : `${meta.name} → ${loc.rel} [L${loc.start}-${loc.end}]`)
        : `${meta.name} → ${meta.file}`);
      if (out.length >= SLICE_CALLEE_CAP) break;
    }
    return out;
  };

  const lines: string[] = [`${file.relativePath} (${file.lineCount} lines) — bodies for: ${wanted.map(s => s.name).join(', ')}`];
  const sliced = wanted.slice(0, SLICE_SYMBOL_CAP);
  if (wanted.length > sliced.length) {
    lines.push(`[${wanted.length} symbols matched; slicing the first ${sliced.length} — narrow \`--symbol\` for the rest: ${wanted.slice(sliced.length).map(s => s.name).join(', ')}]`);
  }

  let spent = 0;
  for (const s of sliced) {
    lines.push('');
    lines.push(`━━ ${s.kind} ${s.name} [L${s.startLine}-${s.endLine}]${s.extendsName ? ` extends ${s.extendsName}` : ''} ━━`);
    const want = s.endLine - s.startLine + 1;
    const room = Math.max(0, SLICE_LINE_BUDGET - spent);
    if (room === 0) {
      lines.push(`   [line budget reached — re-call \`--symbol ${s.name}\` alone to read this body]`);
    } else {
      const take = Math.min(want, room);
      for (let i = s.startLine; i < s.startLine + take && i <= allLines.length; i++) {
        lines.push(`${String(i).padStart(5)}  ${allLines[i - 1]}`);
      }
      if (take < want) lines.push(`   … [+${want - take} more lines truncated by budget — re-call \`--symbol ${s.name}\` alone for the full body]`);
      spent += take;
    }
    // Pointers (not bodies): who calls this, what this calls — each is one directed `--symbol` hop away.
    const callers = callersByName.get(s.name) ?? [];
    if (callers.length) lines.push(`   callers: ${callers.slice(0, 6).join(' · ')}`);
    const callees = calleesOf(s.id);
    if (callees.length) lines.push(`   calls: ${callees.join(' · ')}`);
    if (!callers.length && !callees.length) lines.push('   (no indexed callers/callees)');
  }

  lines.push('');
  lines.push('Bodies delivered inline — no Read needed. Follow `calls:`/`callers:` pointers with another `gs <file> --symbol <name>` to hop without windowing.');
  return { __rawText: lines.join('\n') };
}

function computeNextHint(opts: {
  hasMatch: boolean;
  wantSymbols: boolean;
  filteredSymbolCount: number;
  totalSymbolCount: number;
}): string {
  if (opts.hasMatch && opts.wantSymbols && opts.filteredSymbolCount === 0 && opts.totalSymbolCount > 0) {
    return 'Next: relax or drop `match`; or call again with a narrower `view` (e.g. "imports", "importers").';
  }
  return '';
}

// Full importer list (inbound edges) — capped at IMPORTERS_LIST_CAP at display
// time, not here.
function buildAllImporters(fileId: string, index: CodebaseIndex): string[] {
  const ids = index.inEdges.get(fileId) ?? [];
  return ids
    .map(id => index.files.get(id)?.relativePath)
    .filter((p): p is string => !!p)
    .sort();
}

// Compile a `match` filter for GS. Wrapped in `/.../` → regex; `a|b` →
// OR of case-insensitive substrings; otherwise case-insensitive substring.
// Returns null when no filter is requested or the spec is empty.
/** A gs `match` filter. `substrings` (non-regex forms only): the lowercase strings one of which a matching string
 *  must contain — lets a caller skip text that contains none of them without splitting it into candidates. */
type MatchPredicate = ((s: string) => boolean) & { substrings?: string[] };
function compileMatchPredicate(spec: string | undefined): MatchPredicate | null {
  if (!spec) return null;
  const trimmed = spec.trim();
  if (!trimmed) return null;
  if (trimmed.length >= 2 && trimmed.startsWith('/') && trimmed.endsWith('/')) {
    const body = trimmed.slice(1, -1);
    try {
      const re = new RegExp(body, 'i');
      return (s) => re.test(s);
    } catch {
      // Fall through to substring on malformed regex
    }
  }
  if (trimmed.includes('|')) {
    const alternatives = trimmed
      .split('|')
      .map(s => s.trim().toLowerCase())
      .filter(s => s.length > 0);
    if (alternatives.length > 1) {
      return Object.assign((s: string) => {
        const lower = s.toLowerCase();
        return alternatives.some(a => lower.includes(a));
      }, { substrings: alternatives });
    }
  }
  const lower = trimmed.toLowerCase();
  return Object.assign((s: string) => s.toLowerCase().includes(lower), { substrings: [lower] });
}


// ============================================================================
// Helper: symbolId → { name, file, loc }, one id at a time
// ============================================================================
type SymInfo = { name: string; file: string; loc: { rel: string; start: number; end: number } };
/**
 * What a map over every file's symbols (`map.set(sym.id, …)`, files in index order, last write wins) would answer for
 * an id, without walking every file (a lazy index would read all of them): a symbol id is `${fileId}#${name}`, so its
 * file is the id up to one of its '#'s. Several candidate files (only possible when paths contain '#') → the one
 * latest in index order, as the map's last write.
 */
function symbolLookup(index: CodebaseIndex): (id: string) => SymInfo | undefined {
  const perFile = new Map<string, Map<string, SymInfo>>();
  const ofFile = (fid: string): Map<string, SymInfo> | undefined => {
    let m = perFile.get(fid);
    if (!m) {
      const f = index.files.get(fid);
      if (!f) return undefined;
      m = new Map();
      for (const s of f.symbols) m.set(s.id, { name: s.name, file: f.relativePath, loc: { rel: f.relativePath, start: s.startLine, end: s.endLine } });
      perFile.set(fid, m);
    }
    return m;
  };
  let order: Map<string, number> | null = null;
  return (id) => {
    let hit: SymInfo | undefined, hitFile = '';
    for (let k = id.indexOf('#'); k > 0; k = id.indexOf('#', k + 1)) {
      const fid = id.slice(0, k);
      const s = ofFile(fid)?.get(id);
      if (!s) continue;
      if (hit) {
        order ??= new Map([...index.files.keys()].map((key, i) => [key, i]));
        if (order.get(fid)! < order.get(hitFile)!) continue;
      }
      hit = s; hitFile = fid;
    }
    return hit;
  };
}

// ============================================================================
// Helper: find file by path (exact relative, or suffix)
// ============================================================================
function findFileByPath(
  index: CodebaseIndex,
  pathQuery: string | undefined,
): [string, (typeof index.files extends Map<string, infer V> ? V : never)] | null {
  if (!pathQuery) return null;
  // Normalize
  const normalized = pathQuery.replace(/\\/g, '/');

  // Exact match first
  if (index.files.has(normalized)) {
    return [normalized, index.files.get(normalized)!];
  }

  // Suffix match (over the keys: a lazy index reads only the file it returns)
  for (const id of index.files.keys()) {
    if (id.endsWith(normalized) || id.includes(normalized)) {
      return [id, index.files.get(id)!];
    }
  }

  return null;
}
