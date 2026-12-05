import { describe, it, expect } from 'vitest';
import { appendAnchors } from '../src/retrieve/recall.js';
import type { RetrieveResult, RetrievedNote } from '../src/retrieve/index.js';
import type { CodebaseIndex } from '../src/types.js';

// First-prompt recall rules measured on v-recall1 (coldstart-rag): each ranked note's first anchor is APPENDED after
// find's files, shown or not (never displacing find). The BM25 veto itself is covered in tests/session-facts.test.ts.

const file = (isTestFile = false) => ({ isTestFile, lineCount: 10, tokenEstimate: 40 });
const index = (paths: Record<string, boolean>) => ({ files: new Map(Object.entries(paths).map(([p, t]) => [p, file(t)])) }) as unknown as CodebaseIndex;
const note = (id: string, anchors: string[], path = `.coldstart/notebook/notes/${id}.md`): RetrievedNote =>
  ({ id, title: id, type: 'file', path, anchors, score: 1, source: 'embedding' });
const result = (files: string[], notes: RetrievedNote[]): RetrieveResult =>
  ({ files: files.map((p, i) => ({ path: p, lexRank: i + 1, lexScore: 1 })), notes, query: { notes: '', fileTerms: [] } } as unknown as RetrieveResult);

describe('appendAnchors', () => {
  const idx = index({ 'src/a.ts': false, 'src/b.ts': false, 'src/c.ts': false, 'src/x.ts': false, 'src/y.ts': false, 'tests/x.test.ts': true, 'README.md': false });
  const paths = (r: RetrieveResult) => r.files.map((f) => f.path);

  it("keeps find's files in place and appends each note's first anchor after them", () => {
    const r = appendAnchors(result(['src/a.ts', 'src/b.ts', 'src/c.ts'], [note('n1', ['src/x.ts', 'src/y.ts']), note('n2', ['src/y.ts'])]), idx);
    expect(paths(r)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/x.ts', 'src/y.ts']);
    expect(r.files[3].lexRank).toBe(0); // came from a note, not find
  });

  it('takes the first ELIGIBLE anchor: skips test files, .md files, unindexed paths and files already listed', () => {
    const r = appendAnchors(result(['src/a.ts', 'src/b.ts'], [note('n1', ['tests/x.test.ts', 'README.md', 'src/gone.ts', 'src/a.ts', 'src/c.ts', 'src/x.ts'])]), idx);
    expect(paths(r)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('follows the notes rank order, one file per note, and a note with no eligible anchor adds nothing', () => {
    const r = appendAnchors(result(['src/a.ts'], [note('n1', ['src/c.ts']), note('n2', ['README.md']), note('n3', ['src/b.ts'])]), idx);
    expect(paths(r)).toEqual(['src/a.ts', 'src/c.ts', 'src/b.ts']);
  });

  it('returns the result unchanged when no anchor qualifies', () => {
    const r0 = result(['src/a.ts'], [note('n1', ['README.md'])]);
    expect(appendAnchors(r0, idx)).toBe(r0);
  });
});
