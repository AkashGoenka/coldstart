import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { join } from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { parseFile, buildFileId } from '../src/indexer/parser.js';
import { buildSymbolEdges } from '../src/indexer/symbol-edges.js';
import { baseIndexedFile } from '../src/indexer/indexed-file.js';
import { handleGetStructure } from '../src/server/tools.js';
import type { CodebaseIndex, IndexedFile, Language, SymbolNode } from '../src/types.js';

// Same-file calls (`self.x()`, `this.x()`, Ruby implicit self) must become
// "fileId#Class.method" caller edges — before local-calls.ts they never did,
// so `gs --symbol` showed no callers when every caller lived in the same file.

const SOURCES: Record<string, [Language, string]> = {
  'query.py': ['python', [
    'def helper(x):',
    '    return x',
    '',
    'class QuerySet:',
    '    def filter(self, *args):',
    '        return self._filter_or_exclude(False, args)',
    '',
    '    def exclude(self, *args):',
    '        return self._filter_or_exclude(True, args)',
    '',
    '    def _filter_or_exclude(self, negate, args):',
    '        return helper(args)',
    '',
    '    def other(self, qs):',
    '        return self.query.filter() + qs.filter() + filter(None, []) + self.filter()',
    '',
    'def rec():',
    '    return rec()',
  ].join('\n')],
  'svc.rb': ['ruby', [
    'module Admin',
    '  class Svc',
    '    def self.build',
    '      new.run',
    '      make()',
    '    end',
    '    def self.make; end',
    '    def run(account)',
    '      process(account)',
    '      self.check(account)',
    '      account.process(1)',
    '    end',
    '    def process(a); a; end',
    '    def check(a); a; end',
    '  end',
    'end',
  ].join('\n')],
  'Coord.java': ['java', [
    'package a.b;',
    'public class Coord {',
    '    public boolean commitSync(int x) { return true; }',
    '    private void autoCommit(int t) {',
    '        commitSync(t);',
    '        this.helper();',
    '        other.commitSync(t);',
    '    }',
    '    private void helper() {}',
    '    static class Inner {',
    '        void go() { helper(); local(); }',
    '        void local() {}',
    '    }',
    '}',
  ].join('\n')],
  'srv.go': ['go', [
    'package srv',
    'func helper() int { return 1 }',
    'type Server struct{ db DB }',
    'func (s *Server) Handle() int {',
    '\ts.check()',
    '\ts.db.check()',
    '\treturn helper() + s.Handle()',
    '}',
    'func (s *Server) check() {}',
  ].join('\n')],
  'Svc.kt': ['kotlin', [
    'package a',
    'fun topLevel() = 1',
    'class Svc {',
    '    fun run() { process(); this.check(); other.process(); topLevel() }',
    '    private fun process() {}',
    '    private fun check() {}',
    '}',
  ].join('\n')],
  'Svc.cs': ['csharp', [
    'namespace A {',
    '  public class Svc {',
    '    public void Run() { Process(); this.Check(); other.Process(); }',
    '    private void Process() {}',
    '    private void Check() {}',
    '  }',
    '}',
  ].join('\n')],
  'Svc.php': ['php', [
    '<?php',
    'function helper() { return 1; }',
    'class Svc {',
    '    public function run() { $this->process(); self::make(); parent::make(); $other->process(); helper(); }',
    '    private function process() {}',
    '    private static function make() {}',
    '}',
  ].join('\n')],
  'lib.rs': ['rust', [
    'fn helper() -> i32 { 1 }',
    'pub struct Svc;',
    'impl Svc {',
    '    pub fn run(&self) -> i32 { self.process(); Self::make(); other.process(); helper() }',
    '    fn process(&self) {}',
    '    fn make() {}',
    '}',
  ].join('\n')],
  // 30 methods, each called once from run(): --view callers must cap at 25 symbols.
  'big.py': ['python', [
    'class Big:',
    '    def run(self):',
    ...Array.from({ length: 30 }, (_, i) => `        self.m${i}()`),
    ...Array.from({ length: 30 }, (_, i) => `    def m${i}(self):\n        return ${i}`),
  ].join('\n')],
  'svc.cpp': ['cpp', [
    'int helper() { return 1; }',
    'class Svc {',
    'public:',
    '  void run() { process(); this->check(); other.process(); helper(); }',
    '  void process() {}',
    '  void check() {}',
    '};',
  ].join('\n')],
  // Out-of-line definitions (the usual .cpp shape): named by their class, so bare
  // calls resolve to that class's member, not to another class's same-named one.
  'impl.cpp': ['cpp', [
    'namespace ns {',
    'static int helper() { return 1; }',
    'void Svc::run() { process(); helper(); Other(); }',
    'void Svc::process() {}',
    'void Alt::process() {}',
    'Svc::~Svc() { process(); }',
    'Other::Other() {}',
    '}',
    'void Svc::late() { process(); }',
  ].join('\n')],
};

let dir: string;
const parsed = new Map<string, SymbolNode[]>();
const files: IndexedFile[] = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(join(os.tmpdir(), 'cs-local-calls-'));
  for (const [name, [lang, src]] of Object.entries(SOURCES)) {
    fs.writeFileSync(join(dir, name), src);
    const id = buildFileId(name);
    const p = await parseFile(join(dir, name), lang, id);
    if (!p) throw new Error(`parse failed: ${name}`);
    parsed.set(name, p.symbols);
    files.push({
      ...baseIndexedFile(id, join(dir, name), name, lang, p),
      domainMap: {}, importedByCount: 0, transitiveImportedByCount: 0, isBarrel: false, isTestFile: false,
    });
  }
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const callsOf = (file: string, sym: string): string[] =>
  parsed.get(file)!.find(s => s.name === sym)!.calls.map(c => c.name);

describe('same-file call qualification', () => {
  it('Python: self.m() → same-class method; bare f() → top-level function', () => {
    expect(callsOf('query.py', 'QuerySet.filter')).toEqual(['query.py#QuerySet._filter_or_exclude']);
    expect(callsOf('query.py', 'QuerySet._filter_or_exclude')).toEqual(['query.py#helper']);
  });

  it('Python: other receivers and builtins stay bare; self.filter() is qualified; recursion dropped', () => {
    // self.query.filter(), qs.filter() and builtin filter() all stay the bare name "filter"
    expect(callsOf('query.py', 'QuerySet.other').sort()).toEqual(['filter', 'query.py#QuerySet.filter'].sort());
    expect(callsOf('query.py', 'rec')).toEqual([]);
  });

  it('Ruby: implicit-self and self. calls → same-class method; obj.m() stays bare', () => {
    expect(callsOf('svc.rb', 'Admin::Svc.run').sort()).toEqual(
      ['svc.rb#Admin::Svc.process', 'svc.rb#Admin::Svc.check', 'process'].sort());
  });

  it('Ruby: a singleton method resolves bare calls among singleton methods only', () => {
    expect(callsOf('svc.rb', 'Admin::Svc.self.build').sort()).toEqual(['run', 'svc.rb#Admin::Svc.self.make'].sort());
  });

  it('Java: implicit-this and this. calls → same-class method; nested class walks outward', () => {
    expect(callsOf('Coord.java', 'Coord.autoCommit').sort()).toEqual(
      ['Coord.java#Coord.commitSync', 'Coord.java#Coord.helper', 'commitSync'].sort());
    expect(callsOf('Coord.java', 'Coord.Inner.go').sort()).toEqual(
      ['Coord.java#Coord.helper', 'Coord.java#Coord.Inner.local'].sort());
  });

  // Each: same-class targets qualified, `other.x()` stays the bare name, top-level function qualified.
  it('Go: calls on the method receiver variable → that type; s.db.check() stays bare; recursion dropped', () => {
    expect(callsOf('srv.go', 'Server.Handle').sort()).toEqual(
      ['srv.go#Server.check', 'check', 'srv.go#helper'].sort());
  });

  it('Kotlin: implicit-this and this. → same class; top-level fun qualified', () => {
    expect(callsOf('Svc.kt', 'Svc.run').sort()).toEqual(
      ['Svc.kt#Svc.process', 'Svc.kt#Svc.check', 'process', 'Svc.kt#topLevel'].sort());
  });

  it('C#: implicit-this and this. → same class', () => {
    expect(callsOf('Svc.cs', 'Svc.Run').sort()).toEqual(['Svc.cs#Svc.Process', 'Svc.cs#Svc.Check', 'Process'].sort());
  });

  it('PHP: $this-> and self:: → same class; parent:: ignored; bare → function', () => {
    expect(callsOf('Svc.php', 'Svc.run').sort()).toEqual(
      ['Svc.php#Svc.process', 'Svc.php#Svc.make', 'process', 'Svc.php#helper'].sort());
  });

  it('Rust: self. and Self:: → same impl; bare → top-level fn', () => {
    expect(callsOf('lib.rs', 'Svc::run').sort()).toEqual(
      ['lib.rs#Svc::process', 'lib.rs#Svc::make', 'process', 'lib.rs#helper'].sort());
  });

  it('C++: implicit-this and this-> → same class; bare free function qualified', () => {
    expect(callsOf('svc.cpp', 'Svc::run').sort()).toEqual(
      ['svc.cpp#Svc::process', 'svc.cpp#Svc::check', 'process', 'svc.cpp#helper'].sort());
  });

  it('C++ out-of-line: Svc::m is named by its class; bare calls → own class, then namespace, then ctor', () => {
    expect(parsed.get('impl.cpp')!.map(s => s.name)).toEqual(
      ['ns::helper', 'ns::Svc::run', 'ns::Svc::process', 'ns::Alt::process', 'ns::Svc::~Svc', 'ns::Other::Other', 'Svc::late']);
    expect(callsOf('impl.cpp', 'ns::Svc::run').sort()).toEqual(
      ['impl.cpp#ns::Svc::process', 'impl.cpp#ns::helper', 'impl.cpp#ns::Other::Other'].sort());
    expect(callsOf('impl.cpp', 'ns::Svc::~Svc')).toEqual(['impl.cpp#ns::Svc::process']);
    // outside the namespace block (or after tree-sitter error recovery dropped it): Svc still means ns::Svc
    expect(callsOf('impl.cpp', 'Svc::late')).toEqual(['impl.cpp#ns::Svc::process']);
  });

  it('never leaks the extractor-internal receiver field', () => {
    for (const syms of parsed.values()) for (const s of syms) for (const c of s.calls) expect(c).not.toHaveProperty('recv');
  });
});

describe('gs --symbol shows same-file callers', () => {
  function index(): CodebaseIndex {
    const fm = new Map(files.map(f => [f.id, f]));
    const outEdges = new Map(files.map(f => [f.id, [] as string[]]));
    return {
      rootDir: dir, files: fm, edges: [], symbolEdges: buildSymbolEdges(files, outEdges, fm),
      outEdges, inEdges: new Map(), tokenDocFreq: new Map(), contentTokenPostings: new Map(),
    } as unknown as CodebaseIndex;
  }

  it('lists same-file callers of a non-exported Python method', () => {
    const r = handleGetStructure(index(), { file_path: 'query.py', symbol: '_filter_or_exclude' }) as { __rawText: string };
    expect(r.__rawText).toMatch(/callers: L6 \(QuerySet\.filter\); L9 \(QuerySet\.exclude\)/);
  });

  it('--view callers lists private methods with same-file callers, capped at 25 symbols', () => {
    const r = handleGetStructure(index(), { file_path: 'big.py', view: 'callers' }) as { __rawText: string };
    const listed = r.__rawText.split('\n').filter(l => /^  Big\.m\d+:$/.test(l));
    expect(listed).toHaveLength(25);
    expect(r.__rawText).toContain('L3 (Big.run)');
    expect(r.__rawText).toMatch(/\[\+5 more symbols with callers: .* narrow with `--match`\]/);
    const one = handleGetStructure(index(), { file_path: 'big.py', view: 'callers', match: 'm29' }) as { __rawText: string };
    expect(one.__rawText).toContain('Big.m29:');
  });

  it('lists the implicit-self caller of a private Ruby method', () => {
    const r = handleGetStructure(index(), { file_path: 'svc.rb', symbol: 'process' }) as { __rawText: string };
    expect(r.__rawText).toContain('callers: L9 (Admin::Svc.run)');
  });

  it('C++: --symbol by bare name hits the out-of-line Svc::m and lists its same-file callers', () => {
    const r = handleGetStructure(index(), { file_path: 'impl.cpp', symbol: 'run' }) as { __rawText: string };
    expect(r.__rawText).toContain('ns::Svc::run');
    const p = handleGetStructure(index(), { file_path: 'impl.cpp', symbol: 'process' }) as { __rawText: string };
    expect(p.__rawText).toContain('ns::Alt::process'); // both classes' process, by last segment
    expect(p.__rawText).toMatch(/callers: L3 \(ns::Svc::run\); L6 \(ns::Svc::~Svc\); L9 \(Svc::late\)/);
  });
});
