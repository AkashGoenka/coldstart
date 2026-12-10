import type { SymbolNode } from '../../types.js';
import { addCall, callsFromCollector, qualifyLocalCalls, type CallCollector } from './local-calls.js';
import { firstChildOfType } from './node-helpers.js';
import { makeParser } from './parser-factory.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type TSNode = any;

const getParser = makeParser({ vendored: 'tree-sitter-cpp.wasm' });

/** Collect call_expression callee names + first-seen line.
 *  recv: `f()` → 'bare' (implicit this or free function); `this->m()` → 'self';
 *  `obj.m()` / `ns::f()` → 'other'. */
function collectCalls(node: TSNode, results: CallCollector): void {
  if (node.type === 'call_expression') {
    const fn = node.namedChildren[0];
    const line = node.startPosition.row + 1;
    if (fn?.type === 'identifier') {
      // plain call: helper(x)
      addCall(results, fn.text, line, 'bare');
    } else if (fn?.type === 'field_expression') {
      // member call: obj.method(args) — field_identifier is the method name
      const fieldId = fn.namedChildren.find((c: TSNode) => c.type === 'field_identifier');
      const arg = fn.childForFieldName('argument');
      if (fieldId) addCall(results, fieldId.text, line, arg?.type === 'this' ? 'self' : 'other');
    } else if (fn?.type === 'qualified_identifier') {
      // namespace call: ns::func(args) — last child is the identifier
      const last = fn.namedChildren.at(-1);
      if (last?.type === 'identifier') addCall(results, last.text, line, 'other');
    }
  }
  for (const child of node.namedChildren) {
    collectCalls(child, results);
  }
}

// Same-file calls: implicit-this `m()` / `this->m()` → this class's method, else
// an exact-name symbol here (free functions, out-of-line definitions). See local-calls.ts.
const CPP_LOCAL_CALLS = { bareInClass: true, bareOuterClasses: true, exactRecv: new Set(['bare', 'self'] as const), sep: '::', classSuffixes: true, ctorCalls: true };


export interface CppParseResult {
  imports: string[];
  exports: string[];
  hasDefaultExport: false;
  symbols: SymbolNode[];
  cppDeclarations?: Array<[string, 0 | 1]>;
}

const HEADER_RE = /\.(h|hh|hpp|hxx|h\+\+|inl|ipp)$/i;

const MAX_STRING = 32000;
const CHUNK_SIZE = 4096;

// Headers we know cannot resolve to project files — drop at parse time so they
// don't pollute the unresolved metric and don't waste resolver work.
const STDLIB_EXACT = new Set([
  // C++ standard library
  'algorithm', 'array', 'atomic', 'bitset', 'cassert', 'cctype', 'cerrno',
  'cfloat', 'chrono', 'climits', 'cmath', 'codecvt', 'complex', 'condition_variable',
  'cstddef', 'cstdint', 'cstdio', 'cstdlib', 'cstring', 'ctime', 'cwchar', 'cwctype',
  'deque', 'exception', 'filesystem', 'forward_list', 'fstream', 'functional',
  'future', 'initializer_list', 'iomanip', 'ios', 'iosfwd', 'iostream', 'istream',
  'iterator', 'limits', 'list', 'locale', 'map', 'memory', 'mutex', 'new', 'numeric',
  'optional', 'ostream', 'queue', 'random', 'ratio', 'regex', 'set', 'shared_mutex',
  'sstream', 'stack', 'stdexcept', 'streambuf', 'string', 'string_view',
  'system_error', 'thread', 'tuple', 'type_traits', 'typeindex', 'typeinfo',
  'unordered_map', 'unordered_set', 'utility', 'valarray', 'variant', 'vector',
  // C standard library
  'assert.h', 'ctype.h', 'errno.h', 'float.h', 'limits.h', 'math.h', 'setjmp.h',
  'signal.h', 'stdarg.h', 'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'string.h',
  'time.h', 'wchar.h', 'wctype.h',
  // POSIX
  'unistd.h', 'pthread.h', 'fcntl.h', 'dirent.h', 'sys/stat.h', 'sys/types.h',
  'sys/socket.h', 'sys/mman.h', 'sys/ioctl.h', 'sys/wait.h', 'sys/time.h',
  'sys/resource.h', 'sys/eventfd.h', 'sys/epoll.h', 'sys/inotify.h',
  'netinet/in.h', 'netinet/tcp.h', 'arpa/inet.h', 'netdb.h', 'poll.h', 'sched.h',
  'semaphore.h', 'syslog.h', 'termios.h',
  // Windows
  'windows.h', 'winsock2.h', 'ws2tcpip.h',
]);

const THIRD_PARTY_PREFIXES = [
  'boost/', 'gtest/', 'gmock/', 'benchmark/',
  'Qt5/', 'Qt6/', 'QtCore/', 'QtGui/', 'QtWidgets/', 'QtNetwork/',
  'fmt/', 'spdlog/', 'absl/', 'google/',
  'openssl/', 'zlib.h', 'png.h', 'jpeglib.h',
  'glib-2.0/', 'gio/', 'gtk/', 'cairo/', 'pango/',
  'eigen3/', 'Eigen/', 'opencv2/',
  'protobuf/', 'grpcpp/',
  'event2/', 'sodium/', 'secp256k1',
  'kj/', 'mp/', 'capnp/', 'univalue',
];

function isStdlibOrThirdParty(spec: string): boolean {
  if (STDLIB_EXACT.has(spec)) return true;
  for (const p of THIRD_PARTY_PREFIXES) if (spec.startsWith(p)) return true;
  // Heuristic: single-token no extension and no slash → almost certainly stdlib
  if (!spec.includes('/') && !spec.includes('.')) return true;
  return false;
}

function parseContent(parser: TSNode, content: string): TSNode {
  if (content.length <= MAX_STRING) return parser.parse(content);
  return parser.parse((startIndex: number) => {
    if (startIndex >= content.length) return null;
    return content.slice(startIndex, startIndex + CHUNK_SIZE);
  });
}

/** Declarator → `{ name, qual }`. `qual` is the qualifier path of an out-of-line
 *  definition, template arguments dropped: `void Svc::run()` → { name: 'run', qual: 'Svc' },
 *  `ns::Cls::m` → qual 'ns::Cls', `Tmpl<T>::m` → qual 'Tmpl', `Svc::~Svc` → name '~Svc'. */
function extractName(node: TSNode): { name: string; qual?: string } | null {
  // Walk into pointer/reference declarators to find the actual identifier
  if (node.type === 'identifier' || node.type === 'field_identifier') return { name: node.text };
  if (node.type === 'destructor_name' || node.type === 'operator_name') return { name: node.text };
  if (node.type === 'qualified_identifier') {
    const nameNode = node.childForFieldName('name') ?? node.namedChildren.at(-1);
    const inner = nameNode ? extractName(nameNode) : null;
    if (!inner) return null;
    let scopeNode = node.childForFieldName('scope');
    if (scopeNode?.type === 'template_type') scopeNode = scopeNode.childForFieldName('name');
    // `::f()` (global scope) or an odd scope (decltype, …) → no qualifier from this level
    if (!scopeNode || (scopeNode.type !== 'namespace_identifier' && scopeNode.type !== 'type_identifier')) return inner;
    return { name: inner.name, qual: inner.qual ? `${scopeNode.text}::${inner.qual}` : scopeNode.text };
  }
  if (node.type === 'pointer_declarator' || node.type === 'reference_declarator') {
    return extractName(node.namedChildren[0]);
  }
  if (node.type === 'function_declarator') {
    return extractName(firstChildOfType(node, 'identifier') ??
      firstChildOfType(node, 'qualified_identifier') ??
      node.namedChildren[0]);
  }
  return null;
}

export function parseCppContent(content: string, fileId: string): CppParseResult {
  const parser = getParser();
  let tree;
  try {
    tree = parseContent(parser, content);
  } catch (err) {
    throw new Error(`Tree-sitter failed to parse C++ (${content.length} chars): ${err}`);
  }
  const root: TSNode = tree.rootNode;

  const imports: string[] = [];
  const symbols: SymbolNode[] = [];
  const exports: string[] = [];
  // Header only: functions DECLARED here without a body, [qualified name, 1 = class member].
  // symbol-edges.ts maps a call that reaches one of them to its definition in a .cpp.
  const isHeader = HEADER_RE.test(fileId);
  const declarations: Array<[string, 0 | 1]> = [];

  function visit(node: TSNode, scope?: string, inClass = false): void {
    // Skip ERROR subtrees — macro-expanded code often produces these
    if (node.type === 'ERROR') return;

    const startLine = node.startPosition.row + 1;
    const endLine   = node.endPosition.row + 1;

    // #include "foo.h" or #include <boost/asio.hpp>
    if (node.type === 'preproc_include') {
      // Quoted include: #include "path/to/file.h"
      const quoted = firstChildOfType(node, 'string_literal');
      if (quoted) {
        const raw = quoted.text.replace(/^"|"$/g, '');
        // Also filter third-party for quoted includes — they can't resolve locally
        if (raw && !isStdlibOrThirdParty(raw)) imports.push(raw);
        return;
      }
      // Angle-bracket include: #include <path/to/file.h>
      const sys = firstChildOfType(node, 'system_lib_string');
      if (sys) {
        const raw = sys.text.replace(/^<|>$/g, '');
        // Skip stdlib and third-party — let resolver handle only local includes
        if (raw && !isStdlibOrThirdParty(raw)) imports.push(raw);
      }
      return;
    }

    // class Foo / struct Foo
    if (node.type === 'class_specifier' || node.type === 'struct_specifier') {
      const nameNode = firstChildOfType(node, 'type_identifier');
      // A forward declaration `class CScript;` has no body: not a definition, and indexing
      // it made calls resolve to whichever header forward-declared the class.
      const hasBody = firstChildOfType(node, 'field_declaration_list') !== null;
      if (nameNode && hasBody) {
        const name = scope ? `${scope}::${nameNode.text}` : nameNode.text;
        symbols.push({
          id: `${fileId}#${name}`,
          name,
          kind: 'class',
          startLine,
          endLine,
          isExported: true,
          calls: [],
          implementsNames: [],
        });
        exports.push(nameNode.text);
        // Recurse into body for nested declarations
        const body = firstChildOfType(node, 'field_declaration_list');
        if (body) {
          for (const child of body.namedChildren) visit(child, nameNode.text, true);
        }
      }
      return;
    }

    // Prototype `CAmount GetBlockSubsidy(int h, const Params& p);` or in-class `void run();`
    if (isHeader && (node.type === 'declaration' || node.type === 'field_declaration')) {
      let d = node.childForFieldName('declarator');
      while (d && (d.type === 'pointer_declarator' || d.type === 'reference_declarator')) d = d.childForFieldName('declarator');
      if (d?.type === 'function_declarator') {
        const decl = extractName(d);
        if (decl) {
          const owner = decl.qual ? (scope ? `${scope}::${decl.qual}` : decl.qual) : scope;
          declarations.push([owner ? `${owner}::${decl.name}` : decl.name, inClass ? 1 : 0]);
        }
      }
      return;
    }

    // Function / method definition: return_type declarator body
    if (node.type === 'function_definition') {
      const declarator = node.namedChildren.find(
        (c: TSNode) => c.type === 'function_declarator' ||
          c.type === 'pointer_declarator' ||
          c.type === 'reference_declarator',
      );
      if (declarator) {
        const decl = extractName(declarator);
        if (decl) {
          const { name, qual } = decl;
          // Out-of-line `void Svc::run()` keeps its class: `Svc::run`, or `ns::Svc::run`
          // inside `namespace ns {}`. Its bare calls then resolve to Svc's members
          // first, then to ns's functions (local-calls.ts, walking outward).
          const owner = qual ? (scope ? `${scope}::${qual}` : qual) : scope;
          const qualName = owner ? `${owner}::${name}` : name;
          const callsMap: CallCollector = new Map();
          const body = firstChildOfType(node, 'compound_statement');
          if (body) collectCalls(body, callsMap);
          symbols.push({
            id: `${fileId}#${qualName}`,
            name: qualName,
            kind: owner ? 'method' : 'function',
            startLine,
            endLine,
            isExported: true,
            calls: callsFromCollector(callsMap),
            implementsNames: [],
          });
          if (!scope) exports.push(qualName);
        }
      }
      return;
    }

    // namespace Foo { ... } — recurse with scope
    if (node.type === 'namespace_definition') {
      const nameNode = firstChildOfType(node, 'namespace_identifier') ?? firstChildOfType(node, 'identifier');
      const body = firstChildOfType(node, 'declaration_list');
      if (body) {
        const nsName = nameNode?.text;
        for (const child of body.namedChildren) visit(child, nsName, false);
      }
      return;
    }

    // #ifndef GUARD / #if / #ifdef … #elif / #else … #endif: recurse into every branch,
    // same scope. Every header's include guard wraps the whole file, so without this a
    // header indexed no symbols and no includes (bitcoin: 670 of 677 headers empty).
    if (node.type === 'preproc_ifdef' || node.type === 'preproc_if' ||
        node.type === 'preproc_else' || node.type === 'preproc_elif' || node.type === 'preproc_elifdef') {
      for (const child of node.namedChildren) visit(child, scope, inClass);
      return;
    }

    // extern "C" { ... } or extern "C" single-decl — recurse without new scope
    if (node.type === 'linkage_specification') {
      const body = firstChildOfType(node, 'declaration_list');
      if (body) {
        for (const child of body.namedChildren) visit(child, scope);
      } else {
        // extern "C" fn(...) { ... } — single function_definition, no braces
        for (const child of node.namedChildren) visit(child, scope);
      }
      return;
    }
  }

  for (const node of root.namedChildren) visit(node);

  return {
    imports: [...new Set(imports)],
    exports: [...new Set(exports)],
    hasDefaultExport: false,
    symbols: qualifyLocalCalls(symbols, CPP_LOCAL_CALLS),
    ...(declarations.length ? { cppDeclarations: declarations } : {}),
  };
}
