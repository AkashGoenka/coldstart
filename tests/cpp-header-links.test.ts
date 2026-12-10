import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseFile, buildFileId } from '../src/indexer/parser.js';
import { resolveImports } from '../src/indexer/resolvers/index.js';
import { buildGraph } from '../src/indexer/graph.js';
import { buildSymbolEdges } from '../src/indexer/symbol-edges.js';
import { baseIndexedFile } from '../src/indexer/indexed-file.js';
import { isTestPath } from '../src/indexer/tokenize.js';
import type { IndexedFile, SymbolEdge } from '../src/types.js';

// C++ callers #include a header; the body lives in a .cpp nobody includes. A call
// through the header must land on the definition: in the same-stem .cpp, or in a
// differently named .cpp that includes the header. Before this, bitcoin had 53
// cross-file call edges in total.
const SOURCES: Record<string, string> = {
  'src/svc.h': [
    '#ifndef SVC_H',
    '#define SVC_H',
    '#include "util.h"',
    'namespace app {',
    'int Subsidy(int height);',
    'class Svc {',
    'public:',
    '  void Run();',
    '  int Get() const;',
    '};',
    'class Other { public: int Get() const; };',
    '}',
    '#endif',
  ].join('\n'),
  'src/svc.cpp': [
    '#include "svc.h"',
    'namespace app {',
    'int Subsidy(int height) { return height; }',
    'void Svc::Run() {}',
    'int Svc::Get() const { return 1; }',
    'int Other::Get() const { return 2; }',
    '}',
  ].join('\n'),
  // declared in impl.h, defined in a differently named .cpp that includes it
  'src/impl.h': 'struct Impl { void Flush(); };\nvoid Helper();\n',
  'src/engine.cpp': '#include "impl.h"\nvoid Impl::Flush() {}\nvoid Helper() {}\n',
  'src/util.h': 'int Free();\n',
  'src/caller.cpp': [
    '#include "svc.h"',
    '#include "impl.h"',
    'void Use(app::Svc& s, app::Other& o, Impl& i) {',
    '  s.Run();',
    '  s.Get();',        // Get is declared by two classes: receiver type unknown → no edge
    '  app::Subsidy(3);',
    '  i.Flush();',
    '  Helper();',
    '}',
  ].join('\n'),
};

let dir: string;
let edges: SymbolEdge[];

beforeAll(async () => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'cs-cpp-links-'));
  const files: IndexedFile[] = [];
  for (const [rel, src] of Object.entries(SOURCES)) {
    fs.mkdirSync(join(dir, dirname(rel)), { recursive: true });
    fs.writeFileSync(join(dir, rel), src);
    const id = buildFileId(rel);
    const p = await parseFile(join(dir, rel), 'cpp', id);
    if (!p) throw new Error(`parse failed: ${rel}`);
    files.push({
      ...baseIndexedFile(id, join(dir, rel), rel, 'cpp', p),
      domainMap: {}, importedByCount: 0, transitiveImportedByCount: 0, isBarrel: false, isTestFile: isTestPath(rel),
    });
  }
  const { edges: imports } = await resolveImports(files, dir);
  const { outEdges, inEdges } = buildGraph(files.map(f => f.id), imports);
  edges = buildSymbolEdges(files, outEdges, new Map(files.map(f => [f.id, f])), inEdges);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const callsFrom = (sym: string) => edges.filter(e => e.type === 'calls' && e.from === sym).map(e => e.to).sort();

describe('C++ call through a header → definition in a .cpp', () => {
  it('headers record their declarations (inside the include guard)', async () => {
    const p = await parseFile(join(dir, 'src/svc.h'), 'cpp', 'src/svc.h');
    expect(p!.cppDeclarations).toEqual([['app::Subsidy', 0], ['Svc::Run', 1], ['Svc::Get', 1], ['Other::Get', 1]]);
    const cpp = await parseFile(join(dir, 'src/svc.cpp'), 'cpp', 'src/svc.cpp');
    expect(cpp!.cppDeclarations).toBeUndefined(); // sources declare nothing for others
  });

  it('links same-stem and includer definitions; skips a member name two classes declare', () => {
    expect(callsFrom('src/caller.cpp#Use')).toEqual([
      'src/engine.cpp#Helper',
      'src/engine.cpp#Impl::Flush',
      'src/svc.cpp#app::Subsidy',
      'src/svc.cpp#app::Svc::Run',
    ]);
  });

  it('without importers (old call shape) the C++ pass is skipped', async () => {
    const files: IndexedFile[] = [];
    for (const rel of Object.keys(SOURCES)) {
      const p = await parseFile(join(dir, rel), 'cpp', rel);
      files.push({ ...baseIndexedFile(rel, join(dir, rel), rel, 'cpp', p!), domainMap: {}, importedByCount: 0, transitiveImportedByCount: 0, isBarrel: false, isTestFile: false });
    }
    const { edges: imports } = await resolveImports(files, dir);
    const { outEdges } = buildGraph(files.map(f => f.id), imports);
    const e = buildSymbolEdges(files, outEdges, new Map(files.map(f => [f.id, f])));
    expect(e.filter(x => x.type === 'calls' && x.from === 'src/caller.cpp#Use')).toEqual([]);
  });
});
