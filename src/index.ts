#!/usr/bin/env node
/**
 * coldstart — fast static codebase navigation for AI agents (CLI + MCP).
 *
 * Default invocation = stdio MCP reader over the keeper's cache:
 *   coldstart --root /path/to/project
 *   coldstart --root . --exclude vendor --quiet
 *   coldstart --root . --no-cache
 *   coldstart --root . --no-daemon    # self-contained stdio MCP (no keeper)
 *
 * Subcommands:
 *   coldstart init            # wire coldstart.md into the project
 *   coldstart unwire          # reverse of init — remove coldstart's wiring (--purge = also notebook)
 *   coldstart find / gs       # CLI readers (load the cache, print, exit)
 *   coldstart status          # list every keeper + its index freshness
 *   coldstart restart [--all] # stop the keeper(s); respawn on next read
 *
 * Internal (spawned automatically by readers):
 *   coldstart --root . --daemon       # background keeper (keeps cache fresh)
 */
// MUST stay the first import: V8's linear regex fallback only covers regexes
// created after it is set, i.e. every module imported below. See the file.
import '../hooks/regex-engine.mjs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { walkDirectory } from './indexer/walker.js';
import { parseFile, buildFileId, reportParseTimeout } from './indexer/parser.js';
import { resolveImports } from './indexer/resolvers/index.js';
import { addRailsSyntheticEdges } from './indexer/rails-synthetic.js';
import { addLaravelSyntheticEdges } from './indexer/laravel-synthetic.js';
import { addCSharpSyntheticEdges } from './indexer/csharp-synthetic.js';
import { addDjangoSyntheticEdges } from './indexer/django-synthetic.js';
import { buildGraph } from './indexer/graph.js';
import { isTestPath } from './indexer/tokenize.js';
import { baseIndexedFile } from './indexer/indexed-file.js';
import { buildContentTokenPostings, PostingsBuilder } from './indexer/content-tokens.js';
import { buildSymbolEdges, symbolEdgeLinker } from './indexer/symbol-edges.js';
import { getGitHead } from './indexer/git.js';
import { reconcileChanges } from './indexer/reconcile.js';
import { patchIndex } from './indexer/patch.js';
import { lintIndexInvariants } from './indexer/invariants.js';
import { updateKeeperState, appendRepairLog } from './keeper-state.js';
import { markInflight, clearInflight, readStaleInflight, describeInflight } from './inflight.js';
import { patchThreshold } from './constants.js';
import {
  loadCachedIndex, loadCachedIndexPaged, saveCachedIndex, getCacheDir, updateCachedGitHead, ensureSketches, openLazyIndex,
  spillChunk, pageOverSpill, spillChunkSize,
} from './cache/disk-cache.js';
import { toLight } from './cache/light.js';
import { closeLazyIndex, lazyIndexIsCurrent, pauseLazyIndex, resumeLazyIndex } from './cache/index-db.js';
import { resetParsers } from './indexer/extractors/parser-factory.js';
import { mkdir, rm, readdir } from 'node:fs/promises';
import { notifySketchesSaved } from './embedder/notify.js';
import { startMCPServer } from './server/mcp.js';
import { IndexManager } from './index-manager.js';
import type { IndexContext } from './index-manager.js';
import { readLock, writeLock, deleteLock, isDaemonAlive, getCurrentVersion, watchOwnLockfile, watchOwnBinary } from './daemon-lock.js';
import { ensureKeeper, waitForKeeperCache } from './keeper.js';
import { attachDaemonLogger } from './daemon-log.js';
import { migrateLegacyMcpConfig } from './migrate.js';
import type { CodebaseIndex, Edge, IndexedFile, SymbolEdge } from './types.js';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------
function parseArgs(argv: string[]): {
  root: string;
  rootExplicit: boolean;
  excludes: string[];
  includes: string[];
  cacheDir?: string;
  quiet: boolean;
  noCache: boolean;
  daemon: boolean;
  noDaemon: boolean;
  probe: boolean;
  buildOnce: boolean;
} {
  const args = argv.slice(2);
  let root = '.';
  let rootExplicit = false;
  const excludes: string[] = [];
  const includes: string[] = [];
  let cacheDir: string | undefined;
  let quiet = false;
  let noCache = false;
  let daemon = false;
  let noDaemon = false;
  let probe = false;
  let buildOnce = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--root':
        root = args[++i] ?? root;
        rootExplicit = true;
        break;
      case '--exclude':
        excludes.push(args[++i] ?? '');
        break;
      case '--include':
        includes.push(args[++i] ?? '');
        break;
      case '--cache-dir':
        cacheDir = args[++i];
        break;
      case '--quiet':
        quiet = true;
        break;
      case '--no-cache':
        noCache = true;
        break;
      case '--daemon':
        daemon = true;
        break;
      case '--no-daemon':
        noDaemon = true;
        break;
      case '--probe':
        probe = true;
        break;
      case '--build-once':
        buildOnce = true;
        break;
    }
  }

  return { root, rootExplicit, excludes, includes, cacheDir, quiet, noCache, daemon, noDaemon, probe, buildOnce };
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
function log(quiet: boolean, ...args: unknown[]): void {
  if (!quiet) process.stderr.write(args.join(' ') + '\n');
}

// MCP clients advertise their workspace as a `file://` URI (or sometimes a bare
// path). Resolve the first advertised root to an absolute filesystem path,
// falling back to the CLI-provided root when the client advertises none.
function resolveClientRoot(clientRoots: string[], fallback: string): string {
  if (clientRoots.length === 0) return fallback;
  const uri = clientRoots[0];
  return uri.startsWith('file://') ? fileURLToPath(uri) : resolve(uri);
}

// ---------------------------------------------------------------------------
// Full indexing pipeline
// ---------------------------------------------------------------------------
export async function buildIndex(
  rootDir: string,
  excludes: string[],
  includes: string[],
  quiet: boolean,
): Promise<CodebaseIndex> {
  const start = Date.now();

  // A build that hangs leaves no trace in the log beyond the last phase line —
  // the event loop is blocked, so nothing can report which file it died on.
  // markInflight writes that synchronously, before the work. See inflight.ts.
  markInflight(rootDir, 'walk');
  log(quiet, '[coldstart] Walking filesystem...');
  const walkedFiles = await walkDirectory({ rootDir, excludes, includes });
  log(quiet, `[coldstart] Found ${walkedFiles.length} source files`);

  log(quiet, '[coldstart] Parsing files...');
  const indexedFiles: IndexedFile[] = [];
  const langCount: Record<string, number> = {};
  const allSymbolEdges: SymbolEdge[] = [];

  const BATCH_SIZE = 100;
  const PROGRESS_INTERVAL = 500;
  let parsed_count = 0;

  for (let i = 0; i < walkedFiles.length; i += BATCH_SIZE) {
    const batch = walkedFiles.slice(i, i + BATCH_SIZE);
    // Results land in walk order, not parse-completion order: resolvers break ties by file order (C# namespace
    // imports on Serilog came out different on every build), so completion order made builds unrepeatable.
    const done: Array<IndexedFile | undefined> = new Array(batch.length);
    await Promise.all(
      batch.map(async (wf, j) => {
        try {
          const id = buildFileId(wf.relativePath);
          // The mark is handed to parseFile rather than set here: this whole
          // batch is in flight at once, so a mark set at this line names the
          // last file started, not the one burning the CPU. See parseFile.
          const parsed = await parseFile(wf.absolutePath, wf.language, id,
            () => markInflight(rootDir, 'parse', wf.relativePath,
              { done: parsed_count, total: walkedFiles.length }));
          if (!parsed) return;
          if (parsed.timedOut) await reportParseTimeout(rootDir, wf.relativePath);

          const file: IndexedFile = {
            ...baseIndexedFile(id, wf.absolutePath, wf.relativePath, wf.language, parsed),
            importedByCount: 0,
            transitiveImportedByCount: 0,
            isBarrel: false,
            isTestFile: isTestPath(wf.relativePath),
          };
          done[j] = file;
          langCount[wf.language] = (langCount[wf.language] ?? 0) + 1;
        } catch (err) {
          log(quiet, `[coldstart] Error parsing ${wf.relativePath}: ${err}`);
        } finally {
          parsed_count++;
        }
      }),
    );
    for (const file of done) if (file) indexedFiles.push(file);

    const prevMilestone = Math.floor((parsed_count - batch.length) / PROGRESS_INTERVAL);
    const currMilestone = Math.floor(parsed_count / PROGRESS_INTERVAL);
    const isLast = parsed_count === walkedFiles.length;
    if (currMilestone > prevMilestone || isLast) {
      const pct = Math.round((parsed_count / walkedFiles.length) * 100);
      log(quiet, `[coldstart] ${parsed_count} / ${walkedFiles.length} parsed (${pct}%)`);
    }
  }

  const { edges, outEdges, inEdges } = await linkFiles(indexedFiles, indexedFiles, rootDir, quiet);

  const filesMap = new Map<string, IndexedFile>(indexedFiles.map(f => [f.id, f]));
  for (const e of buildSymbolEdges(indexedFiles, outEdges, filesMap, inEdges)) allSymbolEdges.push(e);
  const contentTokenPostings = buildContentTokenPostings(indexedFiles);

  const gitHead = await getGitHead(rootDir);
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  log(quiet, `[coldstart] Indexed ${indexedFiles.length} files in ${elapsed}s`);
  log(quiet, `[coldstart] Languages: ${Object.entries(langCount).map(([l, c]) => `${l}(${c})`).join(', ')}`);

  // The build finished, so nothing is in flight. A record left behind after
  // this point can only mean the process died mid-work — which is exactly how
  // readStaleInflight tells a hang apart from ordinary progress.
  clearInflight(rootDir);

  return {
    rootDir,
    files: filesMap,
    edges,
    symbolEdges: allSymbolEdges,
    outEdges,
    inEdges,
    contentTokenPostings,
    indexedAt: Date.now(),
    gitHead,
  };
}

/**
 * The link step both full builds share (buildIndex in memory, streamBuildAndSave on light files): resolve imports,
 * add the framework-convention edges, build the graph, then importer counts, barrels and transitive counts. It
 * reads only light fields plus each file's own imports, which it takes from `resolveInput` (the same files, or
 * views of them that carry their imports) — so the streamed build can run it without paging anything in.
 * Symbol edges and content postings are NOT here: they need heavy data, and nothing in this step reads them.
 */
async function linkFiles(
  files: IndexedFile[], resolveInput: IndexedFile[], rootDir: string, quiet: boolean,
): Promise<{ edges: Edge[]; outEdges: Map<string, string[]>; inEdges: Map<string, string[]> }> {
  markInflight(rootDir, 'resolve');
  log(quiet, '[coldstart] Resolving imports...');
  const { edges, unresolved } = await resolveImports(resolveInput, rootDir);
  log(quiet, `[coldstart] Resolved ${edges.length} edges (${unresolved.length} unresolved)`);

  const fileIdSet = new Set(files.map(f => f.id));
  await addRailsSyntheticEdges(files, edges, fileIdSet, rootDir);
  await addLaravelSyntheticEdges(files, edges, fileIdSet, rootDir);
  await addCSharpSyntheticEdges(files, edges, fileIdSet, rootDir);
  await addDjangoSyntheticEdges(files, edges, fileIdSet, rootDir);
  if (!quiet) {
    const langById = new Map(files.map(f => [f.id, f.language]));
    const stats: Record<string, { r: number; u: number }> = {};
    for (const e of edges)  { const l = langById.get(e.from)!; (stats[l] ??= { r: 0, u: 0 }).r++; }
    for (const u of unresolved) { const l = langById.get(u.from)!; (stats[l] ??= { r: 0, u: 0 }).u++; }
    const breakdown = Object.entries(stats)
      .sort((a, b) => (b[1].r + b[1].u) - (a[1].r + a[1].u))
      .map(([l, s]) => `${l}(${s.r}/${s.r + s.u})`)
      .join(', ');
    if (breakdown) process.stderr.write(`[coldstart] Resolution by language: ${breakdown}\n`);
  }

  markInflight(rootDir, 'graph');
  log(quiet, '[coldstart] Building graph...');
  const { outEdges, inEdges } = buildGraph(files.map(f => f.id), edges);
  const byId = new Map(files.map(f => [f.id, f]));
  for (const file of files) {
    file.importedByCount = inEdges.get(file.id)?.length ?? 0;
  }
  for (const file of files) {
    if (file.language === 'typescript' || file.language === 'javascript') {
      file.isBarrel = (file.reexportRatio ?? 0) > 0.5 && file.importedByCount > 1 && file.exports.length > 0;
    }
    file.transitiveImportedByCount = file.importedByCount;
  }
  for (const file of files) {
    if (!file.isBarrel) continue;
    for (const childId of outEdges.get(file.id) ?? []) {
      const child = byId.get(childId);
      if (child) child.transitiveImportedByCount += file.importedByCount;
    }
  }
  return { edges, outEdges, inEdges };
}

/**
 * The keeper's full build (`--build-once`), streamed so the whole index's heavy data is never in memory at once.
 * Same output as buildIndex + saveCachedIndex, in three passes:
 *  1. parse in walk order; every 512 files, spill the chunk's heavy data (full symbols + calls, imports, content
 *     tokens) to disk in the cache's chunk format and keep the file LIGHT (src/cache/light.ts) + its imports;
 *  2. link with light data only: packages, imports, synthetic edges, graph, importer counts, barrels;
 *  3. a streamed save pages each chunk back in, links its calls, adds its postings, writes it and drops it.
 * A heavy field read on a light file throws, so a step that needs more than light data fails loudly.
 * JMRI: holding only light data during the parse cut that phase's peak ~783 → ~505 MB (live 162 → 51 MB).
 */
export async function streamBuildAndSave(
  rootDir: string, excludes: string[], includes: string[], quiet: boolean, baseCacheDir: string | undefined,
): Promise<void> {
  const start = Date.now();
  const cacheDir = getCacheDir(rootDir, baseCacheDir);
  const spillDir = join(cacheDir, `spill-${process.pid}`);
  await removeDeadSpills(cacheDir);
  await rm(spillDir, { recursive: true, force: true });
  await mkdir(spillDir, { recursive: true });
  // The keeper stops a build child with SIGTERM (it exits, or the lockfile goes). Node's default SIGTERM exit skips
  // `finally`, which left spill-<pid>/ (a gzipped copy of the index's heavy data) in the cache dir for good.
  const onTerm = (): void => {
    try { rmSync(spillDir, { recursive: true, force: true }); } catch { /* removeDeadSpills catches it next time */ }
    process.exit(143);
  };
  process.once('SIGTERM', onTerm);
  try {
    markInflight(rootDir, 'walk');
    log(quiet, '[coldstart] Walking filesystem...');
    const walkedFiles = await walkDirectory({ rootDir, excludes, includes });
    log(quiet, `[coldstart] Found ${walkedFiles.length} source files`);

    // --- pass 1: parse + spill ---------------------------------------------
    log(quiet, '[coldstart] Parsing files...');
    const files = new Map<string, IndexedFile>();
    const importsById = new Map<string, string[]>();
    const langCount: Record<string, number> = {};
    const CHUNK = spillChunkSize();
    let pending: IndexedFile[] = [];
    let spilled = 0;
    let spillP: Promise<void> = Promise.resolve();
    const spill = async (): Promise<void> => {
      await spillP; // one spill in flight: bounds the serialized chunks waiting on gzip
      const chunk = pending;
      pending = [];
      spillP = spillChunk(spillDir, spilled++, chunk);
      for (const f of chunk) files.set(f.id, toLight(f));
    };
    const BATCH_SIZE = 100;
    const PROGRESS_INTERVAL = 500;
    let parsedCount = 0;
    for (let i = 0; i < walkedFiles.length; i += BATCH_SIZE) {
      const batch = walkedFiles.slice(i, i + BATCH_SIZE);
      const results: Array<IndexedFile | null> = await Promise.all(batch.map(async (wf) => {
        try {
          const id = buildFileId(wf.relativePath);
          const parsed = await parseFile(wf.absolutePath, wf.language, id,
            () => markInflight(rootDir, 'parse', wf.relativePath, { done: parsedCount, total: walkedFiles.length }));
          if (!parsed) return null;
          if (parsed.timedOut) await reportParseTimeout(rootDir, wf.relativePath);
          return {
            ...baseIndexedFile(id, wf.absolutePath, wf.relativePath, wf.language, parsed),
            importedByCount: 0,
            transitiveImportedByCount: 0,
            isBarrel: false,
            isTestFile: isTestPath(wf.relativePath),
          };
        } catch (err) {
          log(quiet, `[coldstart] Error parsing ${wf.relativePath}: ${err}`);
          return null;
        } finally {
          parsedCount++;
        }
      }));
      // Walk order, not completion order: the table (and so every chunk) comes out the same on every build.
      for (let j = 0; j < results.length; j++) {
        const file = results[j];
        if (!file) continue;
        files.set(file.id, file); // replaced by its light form when its chunk spills
        importsById.set(file.id, file.imports);
        langCount[batch[j].language] = (langCount[batch[j].language] ?? 0) + 1;
        pending.push(file);
        if (pending.length === CHUNK) await spill();
      }
      const prevMilestone = Math.floor((parsedCount - batch.length) / PROGRESS_INTERVAL);
      const currMilestone = Math.floor(parsedCount / PROGRESS_INTERVAL);
      if (currMilestone > prevMilestone || parsedCount === walkedFiles.length) {
        const pct = Math.round((parsedCount / walkedFiles.length) * 100);
        log(quiet, `[coldstart] ${parsedCount} / ${walkedFiles.length} parsed (${pct}%)`);
      }
    }
    if (pending.length) await spill();
    await spillP;
    // Nothing parses after pass 1: drop the tree-sitter runtime (~80 MB of wasm memory on JMRI, external to the JS
    // heap) so the next GC during the save can return it.
    resetParsers();

    // --- pass 2: link, light data only ---------------------------------------
    const indexedFiles = [...files.values()];
    // Resolution reads each file's own imports, the one heavy field it needs. Each view is the light file with its
    // imports on top (the light file is its prototype), so any OTHER heavy read still throws instead of quietly
    // reading undefined.
    const resolveView = indexedFiles.map((f) => Object.create(f, {
      imports: { value: importsById.get(f.id)!, enumerable: true },
    }) as IndexedFile);
    const { edges, outEdges, inEdges } = await linkFiles(indexedFiles, resolveView, rootDir, quiet);
    importsById.clear();

    const index: CodebaseIndex = {
      rootDir, files, edges, symbolEdges: [], outEdges, inEdges,
      contentTokenPostings: new Map(), indexedAt: Date.now(), gitHead: await getGitHead(rootDir),
    };
    log(quiet, `[coldstart] Linked ${indexedFiles.length} files in ${((Date.now() - start) / 1000).toFixed(1)}s`);
    log(quiet, `[coldstart] Languages: ${Object.entries(langCount).map(([l, c]) => `${l}(${c})`).join(', ')}`);

    // --- pass 3: streamed save -------------------------------------------------
    clearInflight(rootDir);
    markInflight(rootDir, 'save', undefined, { baseCacheDir });
    pageOverSpill(index, spillDir);
    const postings = new PostingsBuilder();
    const link = symbolEdgeLinker(outEdges, files, inEdges);
    await saveCachedIndex(index, baseCacheDir, {
      onChunk: (chunkFiles) => {
        for (const e of link(chunkFiles)) index.symbolEdges.push(e);
        for (const f of chunkFiles) postings.add(f);
      },
      afterChunks: () => { index.contentTokenPostings = postings.finish(); },
    });
    log(quiet, `[coldstart] Indexed and saved ${indexedFiles.length} files in ${((Date.now() - start) / 1000).toFixed(1)}s`);
  } finally {
    process.off('SIGTERM', onTerm);
    clearInflight(rootDir, baseCacheDir);
    await rm(spillDir, { recursive: true, force: true });
  }
}

/** Remove spill dirs left by build children that died without cleaning up (SIGKILL, crash, power loss). A dir whose
 *  pid is still alive is left alone: it may be another child's build in progress. */
async function removeDeadSpills(cacheDir: string): Promise<void> {
  let entries: string[];
  try { entries = await readdir(cacheDir); } catch { return; }
  for (const e of entries) {
    const m = /^spill-(\d+)$/.exec(e);
    if (!m || Number(m[1]) === process.pid) continue;
    let alive = true;
    try { process.kill(Number(m[1]), 0); } catch (err) { alive = (err as NodeJS.ErrnoException).code === 'EPERM'; }
    if (!alive) await rm(join(cacheDir, e), { recursive: true, force: true });
  }
}

// Bucket an edge specifier into a coarse key for --probe output.
// - synthetic prefixes like `const:Foo` / `partial:UserService` → `const:*` / `partial:*`
//   (last segment is class-like, generalize it)
// - `convention:django:middleware` → keep as-is (categorical, not class-specific)
// - regular imports (file paths, package names, no colon) → `regular`
function bucketSpecifier(spec: string): string {
  if (!spec.includes(':')) return 'regular';
  const parts = spec.split(':');
  const last = parts[parts.length - 1];
  if (/^[A-Z]/.test(last)) return parts.slice(0, -1).join(':') + ':*';
  return spec;
}

// ---------------------------------------------------------------------------
// Probe mode: walk → parse → resolve, emit JSON stats to stdout, exit.
// Per-language: total imports, resolved, unresolved, plus top-N unresolved
// specifiers (with sample fromFile) so we can tell external libs apart from
// broken-internal resolution gaps.
// ---------------------------------------------------------------------------
async function runProbe(rootDir: string, excludes: string[], includes: string[]): Promise<void> {
  const start = Date.now();
  const walked = await walkDirectory({ rootDir, excludes, includes });
  const tWalk = Date.now() - start;
  const tParseStart = Date.now();

  const indexedFiles: IndexedFile[] = [];
  for (let i = 0; i < walked.length; i += 100) {
    const batch = walked.slice(i, i + 100);
    await Promise.all(batch.map(async (wf) => {
      try {
        const id = buildFileId(wf.relativePath);
        const parsed = await parseFile(wf.absolutePath, wf.language, id);
        if (!parsed) return;
        indexedFiles.push({
          ...baseIndexedFile(id, wf.absolutePath, wf.relativePath, wf.language, parsed),
          importedByCount: 0,
          transitiveImportedByCount: 0,
          isBarrel: false,
          isTestFile: false,
        });
      } catch { /* skip parse errors */ }
    }));
  }

  const tParse = Date.now() - tParseStart;
  const tResolveStart = Date.now();
  const { resolveImportsForFiles, buildPackageIndex } = await import('./indexer/resolvers/index.js');

  // Per-language resolve timing — pass the FULL fileIdSet (resolvers index it
  // once via WeakMap) but invoke per-language so we can attribute time. Java
  // resolves to Kotlin files and vice versa, so we must not narrow the set.
  const fullFileIdSet = new Set(indexedFiles.map(f => f.id));
  // JVM package index over the FULL set — anchors Java/Kotlin FQCN resolution on
  // each file's declared `package`, so non-Maven layouts (e.g. JMRI's java/src/)
  // resolve correctly instead of mis-deriving the package from the path.
  const pkgById = buildPackageIndex(indexedFiles);
  const filesByLang = new Map<string, IndexedFile[]>();
  for (const f of indexedFiles) {
    const arr = filesByLang.get(f.language) ?? [];
    arr.push(f);
    filesByLang.set(f.language, arr);
  }
  const langTimes: Record<string, number> = {};
  let allEdges: Awaited<ReturnType<typeof resolveImportsForFiles>>['edges'] = [];
  let allUnresolved: Awaited<ReturnType<typeof resolveImportsForFiles>>['unresolved'] = [];
  for (const [lang, files] of filesByLang) {
    const t0 = Date.now();
    const r = await resolveImportsForFiles(files, fullFileIdSet, rootDir, pkgById);
    langTimes[lang] = Date.now() - t0;
    allEdges = allEdges.concat(r.edges);
    allUnresolved = allUnresolved.concat(r.unresolved);
  }
  const edges = allEdges;
  const unresolved = allUnresolved;
  const tResolve = Date.now() - tResolveStart;

  await addRailsSyntheticEdges(indexedFiles, edges, fullFileIdSet, rootDir);
  await addLaravelSyntheticEdges(indexedFiles, edges, fullFileIdSet, rootDir);
  await addCSharpSyntheticEdges(indexedFiles, edges, fullFileIdSet, rootDir);
  await addDjangoSyntheticEdges(indexedFiles, edges, fullFileIdSet, rootDir);

  const langById = new Map(indexedFiles.map(f => [f.id, f.language]));
  const fileById = new Map(indexedFiles.map(f => [f.id, f.relativePath]));

  type LangBucket = {
    files: number;
    totalImports: number;
    resolved: number;
    unresolved: number;
    unresolvedBySpec: Map<string, { count: number; sampleFrom: string }>;
  };
  const byLang = new Map<string, LangBucket>();
  const get = (l: string): LangBucket => {
    let b = byLang.get(l);
    if (!b) {
      b = { files: 0, totalImports: 0, resolved: 0, unresolved: 0, unresolvedBySpec: new Map() };
      byLang.set(l, b);
    }
    return b;
  };

  for (const f of indexedFiles) { get(f.language).files++; get(f.language).totalImports += f.imports.length; }
  for (const e of edges) { get(langById.get(e.from)!).resolved++; }
  for (const u of unresolved) {
    const b = get(langById.get(u.from)!);
    b.unresolved++;
    const existing = b.unresolvedBySpec.get(u.specifier);
    if (existing) existing.count++;
    else b.unresolvedBySpec.set(u.specifier, { count: 1, sampleFrom: fileById.get(u.from) ?? '' });
  }

  const edgesBySpecifier: Record<string, number> = {};
  for (const e of edges) {
    const bucket = bucketSpecifier(e.specifier);
    edgesBySpecifier[bucket] = (edgesBySpecifier[bucket] ?? 0) + 1;
  }
  const sortedEdgesBySpecifier = Object.fromEntries(
    Object.entries(edgesBySpecifier).sort((a, b) => b[1] - a[1]),
  );

  const out = {
    rootDir,
    totalFiles: indexedFiles.length,
    totalEdges: edges.length,
    totalUnresolved: unresolved.length,
    elapsedMs: Date.now() - start,
    phaseMs: { walk: tWalk, parse: tParse, resolve: tResolve, resolveByLang: langTimes },
    edgesBySpecifier: sortedEdgesBySpecifier,
    languages: Object.fromEntries(
      [...byLang.entries()]
        .sort((a, b) => b[1].totalImports - a[1].totalImports)
        .map(([lang, b]) => [lang, {
          files: b.files,
          totalImports: b.totalImports,
          resolved: b.resolved,
          unresolved: b.unresolved,
          resolvedRatio: b.totalImports > 0 ? +(b.resolved / b.totalImports).toFixed(3) : 0,
          topUnresolved: [...b.unresolvedBySpec.entries()]
            .sort((a, b) => b[1].count - a[1].count)
            .slice(0, 30)
            .map(([specifier, v]) => ({ specifier, count: v.count, sampleFrom: v.sampleFrom })),
        }]),
    ),
  };

  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

// ---------------------------------------------------------------------------
/**
 * The keeper's full build, in a child process (`--build-once`): it builds, saves the cache and exits; the keeper
 * then loads the result paged. A full build peaks near 1 GB on a 16k-file repo, and V8 never hands that back,
 * so building in the keeper would pin its RSS there until it restarts. The child's stderr goes to the keeper's
 * log. Plain `node` (no keeper V8 flags): the build wants its default young generation.
 */
let buildChild: ReturnType<typeof spawn> | null = null;
// A keeper that exits mid-rebuild (lockfile deleted, binary gone, SIGTERM) takes its build child with it:
// an orphan would keep building and save over the cache the next keeper is already maintaining.
process.on('exit', () => { buildChild?.kill(); });

function runBuildChild(
  root: string, excludes: string[], includes: string[], cacheDir: string | undefined, quiet: boolean,
): Promise<void> {
  const args = [process.argv[1], '--build-once', '--root', root];
  if (cacheDir) args.push('--cache-dir', cacheDir);
  for (const e of excludes) args.push('--exclude', e);
  for (const i of includes) args.push('--include', i);
  if (quiet) args.push('--quiet');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    buildChild = child;
    child.stderr?.on('data', (d: Buffer) => { process.stderr.write(d); });
    child.on('error', (err) => { buildChild = null; reject(err); });
    child.on('exit', (code, signal) => {
      buildChild = null;
      if (code === 0) resolvePromise();
      else reject(new Error(`build child exited with ${signal ?? `code ${code}`}`));
    });
  });
}

// Shared: load from cache or build, then create and return an IndexManager
// ---------------------------------------------------------------------------
async function buildManager(
  finalRoot: string,
  excludes: string[],
  includes: string[],
  cacheDir: string | undefined,
  quiet: boolean,
  noCache: boolean,
  // Keeper only: hold a PAGED index (src/cache/light.ts) and run full builds in a child process. Needs the cache.
  pagedKeeper = false,
): Promise<IndexManager> {
  let index: CodebaseIndex | null = null;
  const paged = pagedKeeper && !noCache;
  const childBuild = async (): Promise<CodebaseIndex> => {
    await runBuildChild(finalRoot, excludes, includes, cacheDir, quiet);
    const loaded = await loadCachedIndexPaged(finalRoot, cacheDir);
    if (!loaded) throw new Error('the build child exited without a loadable cache');
    return loaded;
  };

  if (!noCache) {
    index = paged ? await loadCachedIndexPaged(finalRoot, cacheDir) : await loadCachedIndex(finalRoot, cacheDir);
    if (index) {
      // Startup reconcile: the cache is trusted but files may have changed
      // while no keeper watched (branch switch, edits, pulls). Patch the
      // drift in place — a full rebuild only when the drift is repo-scale.
      const rec = await reconcileChanges(index, finalRoot, excludes, includes);
      const threshold = patchThreshold(index.files.size);
      let outcome: string;
      if (!rec) {
        log(quiet, '[coldstart] Reconcile unavailable — rebuilding index...');
        outcome = 'unavailable → rebuild';
        index = null;
      } else if (rec.changed.size === 0) {
        log(quiet, `[coldstart] Loaded from cache — fresh (${rec.reason})`);
        outcome = `${rec.reason} → fresh`;
        // HEAD can move with zero file drift (committing files the keeper
        // already patched). Refresh the stored head or every reader pays the
        // full HEAD-drift wait on every query, forever.
        const head = await getGitHead(finalRoot);
        if (head !== index.gitHead) {
          index.gitHead = head;
          try { await updateCachedGitHead(finalRoot, head, cacheDir); } catch { /* next full save fixes it */ }
        }
        try { await ensureSketches(index, cacheDir); } catch { /* embedder input only; next save writes it */ }
      } else if (rec.changed.size <= threshold) {
        log(quiet, `[coldstart] Loaded from cache — patching ${rec.changed.size} drifted file(s) (${rec.reason})`);
        if (!noCache) {
          await updateKeeperState(
            finalRoot,
            { inProgress: { kind: 'patch', at: Date.now(), detail: `${rec.changed.size} file(s)` } },
            cacheDir,
          );
        }
        try {
          await patchIndex(index, rec.changed, finalRoot);
          const problems = lintIndexInvariants(index);
          if (problems.length > 0) throw new Error(`invariant violation: ${problems.join(' | ')}`);
          index.gitHead = await getGitHead(finalRoot);
          index.indexedAt = Date.now();
          await saveCachedIndex(index, cacheDir);
          log(quiet, '[coldstart] Reconcile patch done');
          outcome = `${rec.reason} → patched`;
        } catch (err) {
          log(quiet, `[coldstart] Reconcile patch failed (${err}) — rebuilding index...`);
          if (!noCache) await appendRepairLog(finalRoot, 'reconcile-failed', String(err), cacheDir);
          outcome = `${rec.reason} → patch failed, rebuild`;
          index = null;
        }
      } else {
        log(quiet, `[coldstart] ${rec.changed.size} file(s) drifted (> ${threshold}) — rebuilding index...`);
        outcome = `${rec.reason} → over threshold, rebuild`;
        index = null;
      }
      if (!noCache) {
        await updateKeeperState(
          finalRoot,
          { inProgress: null, lastReconcile: { at: Date.now(), detail: outcome } },
          cacheDir,
        );
      }
    }
  }

  if (!index) {
    // This is the branch the reader-wait pathology hangs on: a reader saw the
    // cache behind HEAD, spawned us, and is now blocking — while the drift
    // turned out to be repo-scale and this build will take 30-100s. Say so
    // before starting, so it can serve its stale index and get out.
    if (!noCache) {
      await updateKeeperState(finalRoot, { inProgress: { kind: 'rebuild', at: Date.now() } }, cacheDir);
    }
    try {
      if (paged) {
        index = await childBuild(); // the child saved it (and marked the save in-flight itself)
        log(quiet, '[coldstart] Index built by the build child and loaded (paged)');
      } else {
        index = await buildIndex(finalRoot, excludes, includes, quiet);
        if (!noCache) {
          // Named so `init`'s progress line says "saving" rather than going
          // generic for the seconds a large first save takes.
          markInflight(finalRoot, 'save', undefined, { baseCacheDir: cacheDir });
          try {
            await saveCachedIndex(index, cacheDir);
            log(quiet, '[coldstart] Index saved to cache');
          } catch (err) {
            log(quiet, `[coldstart] Warning: could not save cache: ${err}`);
          } finally {
            clearInflight(finalRoot, cacheDir);
          }
        }
      }
    } finally {
      if (!noCache) await updateKeeperState(finalRoot, { inProgress: null }, cacheDir);
    }
  }

  // The index on disk is current now (fresh / patched / rebuilt): let the embedder diff its vectors against it.
  if (!noCache) notifySketchesSaved(finalRoot, cacheDir);

  const manager = new IndexManager(
    index,
    paged ? childBuild : () => buildIndex(finalRoot, excludes, includes, quiet),
    cacheDir,
    noCache,
    quiet,
  );
  manager.startWatching();
  return manager;
}

// ---------------------------------------------------------------------------
// Keeper mode (`--daemon`): keep the on-disk index FRESH. Watches the repo,
// patches/rebuilds the in-memory index, and writes it to the disk cache that
// the CLI and MCP readers load. It does NOT serve queries — every reader reads
// the cache directly. Lazy-spawned by the first reader; runs until killed or
// its lockfile is removed.
// ---------------------------------------------------------------------------
async function runKeeper(
  finalRoot: string,
  excludes: string[],
  includes: string[],
  cacheDir: string | undefined,
  _quiet: boolean,
  noCache: boolean,
): Promise<void> {
  // Attach the file-backed logger BEFORE the first log() call: the keeper is
  // auto-spawned with stdio: 'ignore', so the log file is the ONLY debug trace.
  const detachLogger = attachDaemonLogger(finalRoot);

  // The keeper IGNORES --quiet: its stderr goes to the log file, never a
  // console (readers spawn it with stdio 'ignore'), and an empty log makes
  // every keeper incident undiagnosable. --quiet keeps its meaning for the
  // MCP reader / --no-daemon modes, which do write to a real stderr.
  const quiet = false;
  void _quiet;

  log(quiet, `[coldstart] Keeper starting — root: ${finalRoot} (PID ${process.pid})`);

  // Exit immediately if another keeper is already alive for this root.
  const existing = await readLock(finalRoot);
  if (existing && isDaemonAlive(existing.pid)) {
    log(quiet, '[coldstart] Another keeper is already running — exiting.');
    detachLogger();
    process.exit(0);
  }

  // Version in the lock lets a reader replace an outdated keeper (cache-format
  // compatibility) on upgrade.
  await writeLock(finalRoot, process.pid, getCurrentVersion());
  log(quiet, `[coldstart] Keeper lock written (PID ${process.pid})`);
  // A record left by a keeper that is GONE names the exact unit of work that
  // killed it — the previous build hung or crashed here and never cleared it.
  // Say so loudly and durably: this is the one moment the evidence exists, and
  // the next build is about to overwrite it.
  if (!noCache) {
    const died = readStaleInflight(finalRoot, cacheDir);
    if (died) {
      const where = describeInflight(died);
      log(quiet, `[coldstart] WARNING: the previous indexer (PID ${died.pid}) died during ${where}`);
      if (died.file) {
        log(quiet, `[coldstart] WARNING: ${died.file} is the prime suspect — it never finished parsing`);
      }
      await appendRepairLog(finalRoot, 'died-in-progress', where, cacheDir);
    }
  }
  // inProgress: null — a keeper killed mid-rebuild leaves its stamp behind, and
  // this is the one moment we know for certain no work is running.
  if (!noCache) await updateKeeperState(finalRoot, { startedAt: Date.now(), inProgress: null }, cacheDir);

  // Auto-migrate legacy npx-based .mcp.json entries (non-fatal).
  try { await migrateLegacyMcpConfig(finalRoot); } catch { /* ignore */ }

  let manager: IndexManager | null = null;
  try {
    // buildManager loads-or-builds the index AND starts the watcher, which
    // patches/rebuilds and debounce-saves the cache on every change.
    manager = await buildManager(finalRoot, excludes, includes, cacheDir, quiet, noCache, true);
    log(quiet, '[coldstart] Keeper index ready — watching for changes');
  } catch (err) {
    log(quiet, `[coldstart] Keeper index build failed: ${err}`);
    await deleteLock(finalRoot).catch(() => {});
    detachLogger();
    process.exit(1);
  }

  const cleanup = (): void => {
    manager?.stopWatching();
    deleteLock(finalRoot).catch(() => {}).finally(() => {
      detachLogger();
      process.exit(0);
    });
  };

  // Exit cleanly if the user removes our lockfile.
  const stopLockWatcher = watchOwnLockfile(finalRoot, () => {
    log(quiet, '[coldstart] Lockfile deleted — shutting down keeper');
    cleanup();
  });

  // Self-reap when our own binary is uninstalled or moved. After `npm uninstall`
  // nothing else can stop us (lockfile untouched, no reader to replace us, the
  // CLI gone), so this is the keeper's only path to a clean death on uninstall.
  const stopBinaryWatcher = watchOwnBinary(resolve(process.argv[1] ?? ''), () => {
    log(quiet, '[coldstart] Keeper binary gone (uninstalled or moved) — shutting down');
    cleanup();
  });

  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  process.on('exit', () => {
    stopLockWatcher();
    stopBinaryWatcher();
    manager?.stopWatching();
    detachLogger();
  });

  // Run forever.
  await new Promise<never>(() => {});
}

// ---------------------------------------------------------------------------
// A disk-cache reader for the long-lived MCP server. Each tool call opens its
// own lazy snapshot of index.db (rows read on demand) and releases it when the
// call is done, so the server holds a connection, not the index (~415 MB on
// JMRI as a resident gz decode), and every call sees the keeper's latest save.
// No index.db yet (a keeper of an older build) → the resident gz index, reloaded
// when the cache file's mtime advances. Either way the server has no watcher of
// its own — the keeper is the single freshness authority.
// ---------------------------------------------------------------------------
export function makeCacheReader(
  finalRoot: string,
  cacheDir: string | undefined,
  quiet: boolean,
): () => Promise<IndexContext> {
  let cached: CodebaseIndex | null = null;
  let lastMtimeMs = 0;
  const metaPath = join(getCacheDir(finalRoot, cacheDir), 'meta.json');
  const currentMtime = (): number => {
    try { return statSync(metaPath).mtimeMs; } catch { return 0; }
  };
  // One lazy index shared by the calls in flight, handed to a new call only while it is CURRENT (lazyIndexIsCurrent:
  // nothing committed since its snapshot began) — otherwise the new call gets a fresh one and the old one closes when
  // its own last call ends. Between calls the live one is paused (no read transaction) and resumed only if still
  // current, so its row caches carry over — a fresh one per call made every call re-read paths + postings and left
  // V8 a heap that settled at ~870 MB on JMRI (vs ~400 resident gz).
  let live: CodebaseIndex | null = null;
  const users = new Map<CodebaseIndex, number>();
  let opening: Promise<CodebaseIndex | null> | null = null;
  const endUse = (ix: CodebaseIndex): void => {
    const n = (users.get(ix) ?? 0) - 1;
    if (n > 0) { users.set(ix, n); return; }
    users.delete(ix);
    if (ix === live) pauseLazyIndex(ix); else closeLazyIndex(ix);
  };
  const acquireLazy = async (): Promise<CodebaseIndex | null> => {
    // a few rounds at most: each lost round means a keeper commit landed mid-open; then take the fresh one as is
    for (let round = 0; ; round++) {
      if (opening) { await opening; continue; }
      if (live) {
        const n = users.get(live) ?? 0;
        if (round >= 3 || (n > 0 ? lazyIndexIsCurrent(live) : resumeLazyIndex(live))) {
          users.set(live, n + 1);
          return live;
        }
        const old = live;
        live = null;
        if (!users.get(old)) closeLazyIndex(old); // else: closed by its last endUse
      }
      opening = openLazyIndex(finalRoot, cacheDir, 'gs', { track: true })
        .catch(() => null)
        .then((ix) => { live = ix; opening = null; return ix; });
      if (!(await opening)) return null;
    }
  };
  return async () => {
    const lazy = await acquireLazy();
    if (lazy) {
      cached = null; // a resident gz index from before the first index.db save is no longer needed
      let done = false;
      return {
        index: lazy, isRebuilding: false,
        release: () => { if (done) return; done = true; endUse(lazy); },
      };
    }
    const m = currentMtime();
    if (!cached || (m > 0 && m > lastMtimeMs)) {
      // 'gs' profile: everything the MCP tools (find/gs/kb_search) read, without
      // the keeper-only build segment. The keeper is the only 'full' loader.
      const fresh = await loadCachedIndex(finalRoot, cacheDir, 'gs', false);
      if (fresh) {
        cached = fresh;
        lastMtimeMs = m;
      } else if (!cached) {
        // No cache yet (keeper still building its first index). Readers never
        // build (B4) — wait for the keeper's first save; in-process build only
        // if no keeper exists at all.
        const wait = await waitForKeeperCache(finalRoot, cacheDir, 180_000,
          (msg) => log(quiet, msg));
        if (wait === 'ready') {
          for (let attempt = 0; attempt < 3 && !cached; attempt++) {
            cached = await loadCachedIndex(finalRoot, cacheDir, 'gs', false);
            if (!cached) await new Promise((r) => setTimeout(r, 500));
          }
        }
        if (!cached) {
          if (wait === 'timeout') {
            throw new Error('coldstart: the keeper is still building the index for this repo — retry in a minute');
          }
          log(quiet, '[coldstart] no keeper available — building in-process (one-off)');
          cached = await buildIndex(finalRoot, [], [], quiet);
          try { await saveCachedIndex(cached, cacheDir); } catch { /* ignore */ }
        }
        lastMtimeMs = currentMtime();
      }
    }
    return { index: cached!, isRebuilding: false };
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const USAGE = `coldstart — fast codebase navigation for AI agents

Usage: coldstart <command> [options]

Navigation
  find <terms...>     rank files relevant to a concept
  gs <file>           one file: symbols, importers, callers
  consumers <file>    who depends on this file
  index               build/refresh the index for this repo

Picture
  graph               open an interactive map of this codebase in your browser

Notebook
  kb <sub>            search | lookup | write | commit | status | lint | repair | render | view | init

Lifecycle
  init                wire coldstart into this repo (asks experience + client)
  unwire              remove coldstart's wiring (--purge also deletes the notebook)
  status              keeper liveness + index freshness
  restart | stop      keeper lifecycle

  --version, -v       print the installed version
  --help, -h          this message

Docs: https://github.com/AkashGoenka/coldstart
`;

async function main(): Promise<void> {
  // `--version`/`--help` are handled FIRST and by exact match. They begin with
  // `-`, so the unknown-command guard further down waves them through into the
  // flag-driven section, where they used to boot the default stdio MCP reader —
  // a server that then sat forever waiting for protocol traffic no one was
  // sending. `coldstart --version` is the first thing anyone types to check an
  // upgrade landed, and having it hang reads as a broken install. Same bug class
  // #92 closed for bare subcommands, left open on the flag path.
  const flagArg = process.argv[2];
  if (flagArg === '--version' || flagArg === '-v') {
    process.stdout.write(`${getCurrentVersion()}\n`);
    return;
  }
  if (flagArg === '--help' || flagArg === '-h') {
    process.stdout.write(USAGE);
    return;
  }

  if (process.argv[2] === 'init') {
    const { runInit } = await import('./init.js');
    await runInit();
    return;
  }

  // `unwire` — reverse of init. Strips coldstart-owned wiring from this repo's
  // client config/files; `--purge` also deletes the notebook. Run before
  // `npm uninstall` (npm can't clean per-repo artifacts).
  if (process.argv[2] === 'unwire') {
    const { runUnwire } = await import('./unwire.js');
    await runUnwire();
    return;
  }

  if (process.argv[2] === 'status') {
    const { runStatus } = await import('./status.js');
    await runStatus();
    return;
  }

  // `restart`/`stop` — kill the keeper for this root (or --all) and clear its
  // lock. The keeper respawns lazily on the next reader (a `coldstart find` or a
  // connected MCP client), so both are really "stop now, fresh keeper on next
  // use"; they share one implementation.
  if (process.argv[2] === 'embed') {
    const { runEmbed } = await import('./embed-cli.js');
    process.exit(await runEmbed(process.argv.slice(3)));
  }

  if (process.argv[2] === 'restart' || process.argv[2] === 'stop') {
    const { runRestart } = await import('./restart.js');
    await runRestart();
    return;
  }

  // CLI query surface — pure-reader `find`/`gs`, plus single-writer `index` prep.
  // These read the on-disk cache directly (kept fresh by the keeper), run the
  // same engine the MCP reader uses, print, exit. (docs/cli-skill-spec.md)
  if (process.argv[2] === 'gs') {
    const { runGs } = await import('./cli.js');
    process.exit(await runGs(process.argv.slice(3), buildIndex));
  }
  if (process.argv[2] === 'find') {
    const { runFind } = await import('./cli.js');
    process.exit(await runFind(process.argv.slice(3), buildIndex));
  }
  // Hidden, eval-facing: the unified retrieval engine (src/retrieve/), raw.
  if (process.argv[2] === 'retrieve') {
    const { runRetrieve } = await import('./retrieve/cli.js');
    const code = await runRetrieve(process.argv.slice(3), buildIndex);
    const { settleWarm } = await import('./embedder/rerank.js');
    await settleWarm();
    process.exit(code);
  }
  // Hidden, hook-facing: prompt-time recall for the UserPromptSubmit hooks (src/retrieve/recall.ts).
  if (process.argv[2] === 'recall') {
    const { runRecallCli } = await import('./retrieve/cli.js');
    const code = await runRecallCli(buildIndex);
    const { settleWarm } = await import('./embedder/rerank.js');
    await settleWarm();
    process.exit(code);
  }
  if (process.argv[2] === 'index') {
    const { runIndexPrep } = await import('./cli.js');
    process.exit(await runIndexPrep(process.argv.slice(3), buildIndex));
  }
  // Consumer counts for the capture hook's graph annotation (fail-open there).
  if (process.argv[2] === 'graph') {
    const { runGraph } = await import('./cli.js');
    process.exit(await runGraph(process.argv.slice(3), buildIndex));
  }

  if (process.argv[2] === 'consumers') {
    const { runConsumers } = await import('./cli.js');
    process.exit(await runConsumers(process.argv.slice(3), buildIndex));
  }
  // Notebook KB — `kb search|write|status|lint|render|init|migrate`.
  if (process.argv[2] === 'kb') {
    const { runKb } = await import('./kb/cli.js');
    process.exit(await runKb(process.argv.slice(3), buildIndex));
  }

  // Anything past this point is a flag-driven invocation: the background keeper
  // (`--daemon`), the self-contained MCP server (`--no-daemon`), `--probe`, or
  // the default stdio MCP reader (how MCP clients launch us — always with
  // `--root`/flags, never a bare subcommand). So a leftover FIRST arg that
  // isn't a flag is an unrecognized command — reject it. Silently falling
  // through meant `coldstart stop` (before `stop` existed) booted an MCP reader
  // that hung on `roots/list` and spawned a keeper (issue: protocol noise + a
  // process that "won't die").
  const firstArg = process.argv[2];
  if (firstArg && !firstArg.startsWith('-')) {
    process.stderr.write(
      `[coldstart] Unknown command: ${firstArg}\n` +
      `Commands: find, gs, index, consumers, graph, kb, status, restart, stop, init, unwire\n`,
    );
    process.exit(2);
  }

  const { root: cliRoot, rootExplicit, excludes, includes, cacheDir, quiet, noCache, daemon, noDaemon, probe, buildOnce } = parseArgs(process.argv);

  // --build-once: the keeper's rebuild child (runBuildChild). Full build + save, then exit — the build's peak
  // memory leaves with this process instead of staying in the keeper's RSS for good.
  if (buildOnce) {
    const finalRoot = resolve(cliRoot);
    await streamBuildAndSave(finalRoot, excludes, includes, quiet, cacheDir);
    process.exit(0);
  }

  // --probe: one-shot stats dump for the validation harness, then exit.
  if (probe) {
    await runProbe(resolve(cliRoot), excludes, includes);
    return;
  }

  // --daemon: background keeper that keeps the on-disk cache fresh (no serving).
  // Lazy-spawned by readers via ensureKeeper().
  if (daemon) {
    const finalRoot = resolve(cliRoot);
    await runKeeper(finalRoot, excludes, includes, cacheDir, quiet, noCache);
    return;
  }

  // --no-daemon: self-contained single-process stdio MCP (builds + watches +
  // serves in-process, no background keeper). Useful for debugging / one-off use.
  if (noDaemon) {
    let manager: IndexManager | null = null;
    let managerReadyResolve!: () => void;
    let managerReadyReject!: (err: Error) => void;
    const managerReady = new Promise<void>((res, rej) => {
      managerReadyResolve = res;
      managerReadyReject = rej;
    });

    const buildAndSet = async (finalRoot: string): Promise<void> => {
      log(quiet, `[coldstart] Starting — root: ${finalRoot}`);
      try {
        await migrateLegacyMcpConfig(finalRoot);
        manager = await buildManager(finalRoot, excludes, includes, cacheDir, quiet, noCache);
        managerReadyResolve();
        log(quiet, '[coldstart] MCP server ready');
      } catch (err) {
        log(quiet, `[coldstart] Fatal: ${err}`);
        managerReadyReject(err instanceof Error ? err : new Error(String(err)));
        process.exit(1);
      }
    };

    if (rootExplicit) {
      buildAndSet(resolve(cliRoot)).catch(() => {});
    }

    await startMCPServer(
      async (clientRoots: string[]) => {
        if (!rootExplicit) {
          buildAndSet(resolveClientRoot(clientRoots, resolve(cliRoot))).catch(() => {});
        }
      },
      async () => {
        await managerReady;
        return manager!.getContext();
      },
      { cacheDir },
    );

    process.on('exit', () => manager?.stopWatching());
    process.on('SIGINT', () => { manager?.stopWatching(); process.exit(0); });
    process.on('SIGTERM', () => { manager?.stopWatching(); process.exit(0); });
    return;
  }

  // Default: stdio MCP server in READER mode. Serves find/gs off the on-disk
  // cache that a background keeper keeps fresh; spawns the keeper if absent.
  // This is the path for no-shell MCP clients (e.g. Claude Desktop).
  {
    let reader: (() => Promise<IndexContext>) | null = null;
    let readerReadyResolve!: () => void;
    const readerReady = new Promise<void>(res => { readerReadyResolve = res; });

    const initRoot = async (finalRoot: string): Promise<void> => {
      log(quiet, `[coldstart] MCP reader — root: ${finalRoot}`);
      await ensureKeeper(finalRoot);
      reader = makeCacheReader(finalRoot, cacheDir, quiet);
      readerReadyResolve();
    };

    if (rootExplicit) {
      void initRoot(resolve(cliRoot));
    }

    await startMCPServer(
      async (clientRoots: string[]) => {
        if (!rootExplicit) {
          void initRoot(resolveClientRoot(clientRoots, resolve(cliRoot)));
        }
      },
      async () => {
        await readerReady;
        return reader!();
      },
      { cacheDir },
    );
    return;
  }
}

main().catch(err => {
  process.stderr.write(`[coldstart] Fatal error: ${err}\n`);
  process.exit(1);
});
