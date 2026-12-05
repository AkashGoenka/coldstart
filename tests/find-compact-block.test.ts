import { describe, it, expect } from 'vitest';
import { compactRole, compactRead, compactWired, compactSummary, compactPreview } from '../src/server/find.js';

// The compact block is what prompt-time recall injects as its files block (FindOpts.blocksFor). Plain `find` never
// uses these. Fixtures are shaped like real JMRI find output (2026-12-05).

describe('compactRole', () => {
  it('keeps only defines / named-for clauses and drops imports and mentions', () => {
    expect(compactRole('defines `decoder`, `product`; imports `List`, `Map`; mentions `cv8`; named for `Roster`'))
      .toBe('defines `decoder`, `product`; named for `Roster`');
  });

  it('caps the whole line at 6 terms across clauses and marks the cut', () => {
    expect(compactRole('defines `a`, `b`, `c`, `d`, `e`; named for `f`, `g`')).toBe('defines `a`, `b`, `c`, `d`, `e`; named for `f`, …');
    expect(compactRole('defines `a`, `b`, `c`, `d`, `e`, `f`, `g`, `h`')).toBe('defines `a`, `b`, `c`, `d`, `e`, `f`, …');
    expect(compactRole('defines `a`, `b`, `c`, `d`, `e`, `f`; named for `g`')).toBe('defines `a`, `b`, `c`, `d`, `e`, `f`');
  });

  it('is empty when the file only imports or mentions the terms (the Role line is then omitted)', () => {
    expect(compactRole('imports `List`; mentions `cv8`')).toBe('');
  });
});

describe('compactRead', () => {
  it('keeps 3 symbols, strips the class prefix the path already names, and counts the rest', () => {
    expect(compactRead([
      'LocoNetMessageInterpret.interpretOpcPanelQuery [L2887-2905]',
      'LocoNetMessageInterpret.queryOnOff [L5148-5150]',
      'LocoNetMessageInterpret.interpretExtendedSlot_Query_Mode_248 [L5159-5179]',
      'LocoNetMessageInterpret.a [L1-2]', 'LocoNetMessageInterpret.b [L3-4]', 'LocoNetMessageInterpret.c [L5-6]',
    ])).toBe('interpretOpcPanelQuery [L2887-2905], queryOnOff [L5148-5150], interpretExtendedSlot_Query_Mode_248 [L5159-5179], … (+3)');
  });

  it('leaves bare symbols alone and adds no count when nothing is cut', () => {
    expect(compactRead(['logFilePaths [L965-967]'])).toBe('logFilePaths [L965-967]');
  });
});

describe('compactWired', () => {
  it('keeps at most 2 names per relation', () => {
    expect(compactWired('used by `A.java`, `B.java`, `C.java` · uses `D.java`, `E.java` · near `F.java`'))
      .toBe('used by `A.java`, `B.java`, … · uses `D.java`, `E.java` · near `F.java`');
  });
});

describe('compactSummary', () => {
  const tail = ' [fresh] · full note: .coldstart/notebook/notes/x.md';

  it('keeps the first sentence plus the freshness tag and the full-note path', () => {
    expect(compactSummary(`   Summary: Holds the roster. Also reads files. And more.${tail}`)).toBe(`   Summary: Holds the roster.${tail}`);
  });

  it('cuts a long first sentence at 200 chars on a word boundary and marks it', () => {
    const long = 'word '.repeat(60).trim() + '.';
    const out = compactSummary(`   Summary: ${long}${tail}`);
    const body = out.slice('   Summary: '.length, out.indexOf(tail));
    expect(body.endsWith(' …')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(202);
    expect(body).not.toMatch(/\bwor …$/); // never mid-word
    expect(out.endsWith(tail)).toBe(true);
  });

  it('does not split on a dot inside a name or version', () => {
    expect(compactSummary(`   Summary: Reads meta.json and v18 segments. Second.${tail}`)).toBe(`   Summary: Reads meta.json and v18 segments.${tail}`);
  });
});

describe('compactPreview', () => {
  it('keeps only the first snippet: its header and at most 2 body lines', () => {
    expect(compactPreview([
      '   in method X.run [L10-90]:', '     L12: a', '     L13: b', '     L14: c',
      '   near L200:', '     L200: d',
    ])).toEqual(['   in method X.run [L10-90]:', '     L12: a', '     L13: b']);
  });

  it('drops a header with no body line, and an empty preview', () => {
    expect(compactPreview(['   near L129:'])).toEqual([]);
    expect(compactPreview([])).toEqual([]);
  });
});
