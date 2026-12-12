import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import type { Language, ParsedFile } from '../types.js';
import { parseTsContent } from './ts-parser.js';
import { parseJavaContent } from './extractors/java.js';
import { parseRubyContent } from './extractors/ruby.js';
import { parsePythonContent } from './extractors/python.js';
import { parseGoContent } from './extractors/go.js';
import { parseRustContent } from './extractors/rust.js';
import { findRustWorkspace, type RustWorkspaceInfo } from './rust-workspace.js';
import { parseCSharpContent } from './extractors/csharp.js';
import { parsePhpContent } from './extractors/php.js';
import { parseKotlinContent } from './extractors/kotlin.js';
import { parseCppContent } from './extractors/cpp.js';
import { extractAngularJsSymbols } from './extractors/angularjs.js';
import { parseGraphQLContent } from './extractors/graphql.js';
import { parseYamlContent } from './extractors/yaml.js';
import { parseTomlContent } from './extractors/toml.js';
import { parseEnvContent } from './extractors/env.js';
import { parseXmlContent } from './extractors/xml.js';
import { parseGroovyContent } from './extractors/groovy.js';
import { extractContentTokens } from './content-tokens.js';
import { ensureParsersReady, parsersReady, resetParsers } from './extractors/parser-factory.js';
import { appendRepairLog } from '../keeper-state.js';
import { runWithTimeout, parseTimeoutMs, ParseTimeoutError } from './parse-guard.js';

const MAX_FILE_SIZE = 1_000_000; // 1 MB

/**
 * Extract all <script> block bodies from a Vue or Svelte SFC and return them
 * concatenated. Handles both <script> and <script setup>, with any lang attr.
 * Returns null if no script block is found.
 */
export function extractSfcScripts(content: string): string | null {
  // A forward scan, not the regex it replaced:
  // /<script(?:\s[^>]*)?>[\s\S]*?<\/script(?:\s[^>]*)?>/gi
  // was cubic — its three loose spans overlap, so a .vue file full of
  // `<script ` with no close cost ~n³ (1.5s at 20KB, effectively forever at
  // the 1MB file cap). Same tags matched: HTML parsers accept whitespace and
  // even junk attributes in a tag (`</script >`, `</script\t\n bar>`), so
  // after the name comes `>` directly, or whitespace and then anything up to
  // the first `>`. tests/sfc-scripts.test.ts pins it to the old regex.
  const blocks: string[] = [];
  const open = /<script/gi;
  const close = /<\/script/gi;
  let from = 0;
  for (;;) {
    open.lastIndex = from;
    const o = open.exec(content);
    if (!o) break;
    const bodyStart = tagEnd(content, o.index + o[0].length);
    if (bodyStart === NO_GT) break; // no `>` left anywhere → nothing more can match
    if (bodyStart === NOT_A_TAG) { from = o.index + 1; continue; } // `<scripts>` etc.
    close.lastIndex = bodyStart;
    let found = false;
    let c: RegExpExecArray | null;
    while ((c = close.exec(content)) !== null) {
      const end = tagEnd(content, c.index + c[0].length);
      if (end === NO_GT) break;
      if (end === NOT_A_TAG) continue;
      blocks.push(content.slice(bodyStart, c.index));
      from = end;
      found = true;
      break;
    }
    // No close after this open means none after any later open either.
    if (!found) break;
  }
  return blocks.length > 0 ? blocks.join('\n') : null;
}

const NOT_A_TAG = -1;
const NO_GT = -2;

/** Index just past the `>` ending a tag whose name ends at `i`: `>` directly,
 *  or whitespace then everything up to the first `>`. */
function tagEnd(s: string, i: number): number {
  const ch = s[i];
  if (ch === '>') return i + 1;
  if (ch === undefined || !/\s/.test(ch)) return NOT_A_TAG;
  const gt = s.indexOf('>', i);
  return gt === -1 ? NO_GT : gt + 1;
}

/**
 * Extract TypeScript frontmatter from an Astro file (content between --- fences).
 * Returns null if no frontmatter is present.
 */
function extractAstroFrontmatter(content: string): string | null {
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : null;
}

/**
 * @param onWork Called immediately before each SYNCHRONOUS section of work on
 *   this file, so a caller can record what is in flight (see inflight.ts).
 *   It must be invoked here rather than at the call site: the caller runs a
 *   whole batch through `Promise.all`, and the awaits below (grammar load,
 *   file read) let every file in that batch get past the call site before any
 *   of them reaches the CPU-bound work — so a mark set out there names the
 *   last file STARTED, not the one actually running. Verified: it reported an
 *   innocent file while a different one spun. There must be no `await`
 *   between a call to this and the synchronous work it announces.
 */
export async function parseFile(
  filePath: string,
  language: Language,
  fileId = '',
  onWork?: () => void,
): Promise<ParsedFile | null> {
  await ensureParsersReady(); // one-time (idempotent) load of the web-tree-sitter grammars
  let content: string;
  try {
    const buf = await readFile(filePath);
    if (buf.length > MAX_FILE_SIZE) return null;
    content = buf.toString('utf-8');
  } catch {
    return null;
  }

  // Everything below is synchronous and runs under ONE time limit (see
  // parse-guard.ts): tree-sitter, our extractors and the content-token scan.
  // The one lookup that needs I/O, the Rust workspace, is done first so that no
  // await sits inside the guarded section.
  const rustWs = language === 'rust' ? await findRustWorkspace(dirname(filePath)) : null;
  // Another file may have hit the time limit (and thrown away the runtime)
  // while this one awaited its read; reload before the guarded section. No
  // await may follow this line before runWithTimeout.
  if (!parsersReady()) await ensureParsersReady();
  onWork?.();
  const ms = parseTimeoutMs();
  try {
    return ownStrings(runWithTimeout(() => {
      const parsed = parseByLanguage(filePath, language, fileId, content, rustWs);
      // Content-token channel is language-agnostic: shaped full-body identifiers
      // with provenance bits, extracted once here for every indexed language.
      parsed.contentTokens = extractContentTokens(content, fileId || filePath);
      return parsed;
    }, ms));
  } catch (err) {
    if (!(err instanceof ParseTimeoutError)) throw err;
    // The stop may have left the wasm runtime itself broken (stale heap views
    // after a memory grow), not just this parser: reload the whole runtime.
    resetParsers();
    // Indexed by path only (same shape as an unsupported language), and
    // flagged so the build logs it. Its fingerprint is still stamped, so it is
    // retried only when the file changes, not on every start.
    return { ...pathOnlyParse(content), timedOut: true };
  }
}

/**
 * Give every string in a parse result its own memory. A name taken from the
 * source (tree-sitter's `node.text` is `input.slice(...)`, and our regex/slice
 * extractors do the same) is, in V8, a SLICE: a pointer into the whole file's
 * text, so keeping one 20-character package name keeps the entire file alive.
 * On JMRI (16k files) that pinned ~107 MB of source text in a full build: live
 * heap after parsing 269 → 162 MB with this copy, for ~180 ms of a ~38 s parse.
 * `(' ' + s).slice(1)` flattens into a new string sized to `s`; strings under
 * 13 chars are never slices in V8, so they are returned as is. Mutates in place
 * (keeps the result's exact shape, unlike a JSON round-trip, which also drops
 * undefined fields).
 */
function ownStrings<T>(v: T): T {
  if (typeof v === 'string') return (v.length < 13 ? v : (' ' + v).slice(1)) as T;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = ownStrings(v[i]);
  } else if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k in o) o[k] = ownStrings(o[k]);
  }
  return v;
}

/** Say, in the log and in repair.jsonl (which `status` shows), that a file
 *  hit the parse time limit and was indexed by path only. */
export async function reportParseTimeout(rootDir: string, relPath: string): Promise<void> {
  const detail = `${relPath} took over ${parseTimeoutMs()}ms to parse — skipped, indexed by path only (retried when the file changes)`;
  console.error(`[coldstart] WARNING: ${detail}`);
  await appendRepairLog(rootDir, 'parse-timeout', detail);
}

/** A file indexed by its path alone: no imports, exports or symbols. */
function pathOnlyParse(content: string): ParsedFile {
  return {
    imports: [],
    exports: [],
    hasDefaultExport: false,
    hash: createHash('md5').update(content).digest('hex'),
    lineCount: content.split('\n').length,
    tokenEstimate: Math.ceil(content.length / 4),
    symbols: [],
  };
}

function parseByLanguage(
  filePath: string,
  language: Language,
  fileId: string,
  content: string,
  rustWs: RustWorkspaceInfo | null,
): ParsedFile {
  const hash = createHash('md5').update(content).digest('hex');
  const lineCount = content.split('\n').length;
  const tokenEstimate = Math.ceil(content.length / 4);

  // -------------------------------------------------------------------------
  // TS/JS: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'typescript' || language === 'javascript') {
    const isTsx = filePath.endsWith('.tsx');
    let tsResult;
    try {
      tsResult = parseTsContent(content, fileId || filePath, isTsx);
    } catch (err) {
      // Tree-sitter parse error — skip symbol extraction but continue with imports/exports
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      tsResult = { imports: [], exports: [], hasDefaultExport: false, symbols: [], reexportRatio: 0 };
    }

    // AngularJS 1.x: merge registered names + this./\$scope. methods as pseudo-exports
    if (language === 'javascript') {
      const ngSymbols = extractAngularJsSymbols(content);
      if (ngSymbols.length > 0) {
        tsResult = { ...tsResult, exports: [...tsResult.exports, ...ngSymbols] };
      }
    }

    return {
      imports: tsResult.imports,
      exports: tsResult.exports,
      hasDefaultExport: tsResult.hasDefaultExport,
      hash,
      lineCount,
      tokenEstimate,
      symbols: tsResult.symbols,
      reexportRatio: tsResult.reexportRatio,
    };
  }

  // -------------------------------------------------------------------------
  // Java: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'java') {
    let javaResult;
    try {
      javaResult = parseJavaContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      javaResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [], packageName: '' };
    }

    return {
      imports: javaResult.imports,
      exports: javaResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: javaResult.symbols,
      packageName: javaResult.packageName,
    };
  }

  // -------------------------------------------------------------------------
  // Ruby: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'ruby') {
    let rubyResult;
    try {
      rubyResult = parseRubyContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      rubyResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: rubyResult.imports,
      exports: rubyResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: rubyResult.symbols,
      constantReferences: rubyResult.constantReferences,
    };
  }

  // -------------------------------------------------------------------------
  // Python: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'python') {
    let pythonResult;
    try {
      pythonResult = parsePythonContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      pythonResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: pythonResult.imports,
      exports: pythonResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: pythonResult.symbols,
      djangoConventionRefs: pythonResult.djangoConventionRefs,
      submoduleImportCandidates: pythonResult.submoduleImportCandidates,
    };
  }

  // -------------------------------------------------------------------------
  // Go: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'go') {
    let goResult;
    try {
      goResult = parseGoContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      goResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: goResult.imports,
      exports: goResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: goResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // Rust: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'rust') {
    let rustResult;
    try {
      rustResult = parseRustContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      rustResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    // Filter `use crate_name::…` specifiers to only those whose leading
    // segment matches a workspace member crate. External crates (third-party
    // deps like `bytes`, `criterion`) are out of scope — including them in
    // imports[] would just inflate unresolved counts without yielding edges.
    const workspaceCrates = rustWs?.crates;
    const filteredImports = workspaceCrates
      ? rustResult.imports.filter(spec => {
          if (!spec.includes('::')) return true; // mod / extern crate / bare use
          return workspaceCrates.has(spec.split('::')[0]);
        })
      : rustResult.imports.filter(spec => !spec.includes('::'));

    return {
      imports: filteredImports,
      exports: rustResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: rustResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // C#: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'csharp') {
    let csharpResult;
    try {
      csharpResult = parseCSharpContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      csharpResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: csharpResult.imports,
      exports: csharpResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: csharpResult.symbols,
      partialDeclarations: csharpResult.partialDeclarations,
      packageName: csharpResult.packageName,
    };
  }

  // -------------------------------------------------------------------------
  // PHP: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'php') {
    let phpResult;
    try {
      phpResult = parsePhpContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      phpResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: phpResult.imports,
      exports: phpResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: phpResult.symbols,
      eloquentRelations: phpResult.eloquentRelations,
      containerResolutions: phpResult.containerResolutions,
    };
  }

  // -------------------------------------------------------------------------
  // Kotlin: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'kotlin') {
    let kotlinResult;
    try {
      kotlinResult = parseKotlinContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      kotlinResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [], packageName: '' };
    }

    return {
      imports: kotlinResult.imports,
      exports: kotlinResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: kotlinResult.symbols,
      packageName: kotlinResult.packageName,
    };
  }

  // -------------------------------------------------------------------------
  // C++: use Tree-sitter for symbol-level extraction
  // -------------------------------------------------------------------------
  if (language === 'cpp') {
    let cppResult;
    try {
      cppResult = parseCppContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      cppResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: cppResult.imports,
      exports: cppResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: cppResult.symbols,
      cppDeclarations: cppResult.cppDeclarations,
    };
  }

  // -------------------------------------------------------------------------
  // Vue / Svelte: extract <script> blocks and parse as TS/JS
  // -------------------------------------------------------------------------
  if (language === 'vue' || language === 'svelte') {
    const scriptContent = extractSfcScripts(content);
    if (!scriptContent) {
      return { imports: [], exports: [], hasDefaultExport: false, hash, lineCount, tokenEstimate, symbols: [] };
    }
    let tsResult;
    try {
      tsResult = parseTsContent(scriptContent, fileId || filePath, false);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      tsResult = { imports: [], exports: [], hasDefaultExport: false, symbols: [], reexportRatio: 0 };
    }
    return {
      imports: tsResult.imports,
      exports: tsResult.exports,
      hasDefaultExport: tsResult.hasDefaultExport,
      hash,
      lineCount,
      tokenEstimate,
      symbols: tsResult.symbols,
      reexportRatio: tsResult.reexportRatio,
    };
  }

  // -------------------------------------------------------------------------
  // Astro: extract frontmatter (--- fences) and parse as TS
  // -------------------------------------------------------------------------
  if (language === 'astro') {
    const frontmatter = extractAstroFrontmatter(content);
    if (!frontmatter) {
      return { imports: [], exports: [], hasDefaultExport: false, hash, lineCount, tokenEstimate, symbols: [] };
    }
    let tsResult;
    try {
      tsResult = parseTsContent(frontmatter, fileId || filePath, false);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      tsResult = { imports: [], exports: [], hasDefaultExport: false, symbols: [], reexportRatio: 0 };
    }
    return {
      imports: tsResult.imports,
      exports: tsResult.exports,
      hasDefaultExport: tsResult.hasDefaultExport,
      hash,
      lineCount,
      tokenEstimate,
      symbols: tsResult.symbols,
      reexportRatio: tsResult.reexportRatio,
    };
  }

  // -------------------------------------------------------------------------
  // GraphQL: regex-based extractor (operations, fragments, type-system defs)
  // -------------------------------------------------------------------------
  if (language === 'graphql') {
    const gqlResult = parseGraphQLContent(content, fileId || filePath);
    return {
      imports: gqlResult.imports,
      exports: gqlResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: gqlResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // YAML: tree-sitter extractor (top-level and one-level-nested keys)
  // -------------------------------------------------------------------------
  if (language === 'yaml') {
    const yamlResult = parseYamlContent(content, fileId || filePath);
    return {
      imports: yamlResult.imports,
      exports: yamlResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: yamlResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // TOML: tree-sitter extractor (sections, keys, array-of-tables)
  // -------------------------------------------------------------------------
  if (language === 'toml') {
    const tomlResult = parseTomlContent(content, fileId || filePath);
    return {
      imports: tomlResult.imports,
      exports: tomlResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: tomlResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // .env: regex-based extractor (variable names)
  // -------------------------------------------------------------------------
  if (language === 'env') {
    const envResult = parseEnvContent(content, fileId || filePath);
    return {
      imports: envResult.imports,
      exports: envResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: envResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // XML: tree-sitter-based extractor (attributes, element text)
  // -------------------------------------------------------------------------
  if (language === 'xml') {
    let xmlResult;
    try {
      xmlResult = parseXmlContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      xmlResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: xmlResult.imports,
      exports: xmlResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: xmlResult.symbols,
    };
  }

  // -------------------------------------------------------------------------
  // Groovy: tree-sitter-based extractor (Gradle DSL, Jenkinsfile DSL)
  // -------------------------------------------------------------------------
  if (language === 'groovy') {
    let groovyResult;
    try {
      groovyResult = parseGroovyContent(content, fileId || filePath);
    } catch (err) {
      console.error(`[parser] Tree-sitter error in ${fileId || filePath}: ${err}`);
      groovyResult = { imports: [], exports: [], hasDefaultExport: false as const, symbols: [] };
    }

    return {
      imports: groovyResult.imports,
      exports: groovyResult.exports,
      hasDefaultExport: false,
      hash,
      lineCount,
      tokenEstimate,
      symbols: groovyResult.symbols,
    };
  }

  // Token-only fallback: template formats (erb, haml, slim), static assets
  // (html, css, json, markdown), and unsupported languages. No AST parsing —
  // the file is still indexed (by path).
  return {
    imports: [],
    exports: [],
    hasDefaultExport: false,
    hash,
    lineCount,
    tokenEstimate,
    symbols: [],
  };
}

export function buildFileId(relativePath: string): string {
  // Normalise to forward slashes for cross-platform stability
  return relativePath.replace(/\\/g, '/');
}
