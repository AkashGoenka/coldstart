import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promoteAnchors, sharesAWord } from '../src/retrieve/recall.js';
import type { RetrieveResult, RetrievedNote } from '../src/retrieve/index.js';
import type { CodebaseIndex } from '../src/types.js';

// First-prompt recall rules measured on v-recall1 (coldstart-rag): anchors of the shown notes go right AFTER find's #1
// (never above it), and a note sharing no word with the prompt's terms is dropped.

const file = (isTestFile = false) => ({ isTestFile, lineCount: 10, tokenEstimate: 40 });
const index = (paths: Record<string, boolean>) => ({ files: new Map(Object.entries(paths).map(([p, t]) => [p, file(t)])) }) as unknown as CodebaseIndex;
const note = (id: string, anchors: string[], path = `.coldstart/notebook/notes/${id}.md`): RetrievedNote =>
  ({ id, title: id, type: 'file', path, anchors, score: 1, source: 'embedding' });
const result = (files: string[], notes: RetrievedNote[]): RetrieveResult =>
  ({ files: files.map((p, i) => ({ path: p, lexRank: i + 1, lexScore: 1 })), notes, query: { notes: '', fileTerms: [] } } as unknown as RetrieveResult);

describe('promoteAnchors', () => {
  const idx = index({ 'src/a.ts': false, 'src/b.ts': false, 'src/c.ts': false, 'src/x.ts': false, 'tests/x.test.ts': true, 'README.md': false });

  it("keeps find's #1 first and puts the notes' anchors right after it", () => {
    const r = promoteAnchors(result(['src/a.ts', 'src/b.ts', 'src/c.ts'], [note('n1', ['src/x.ts'])]), idx, ['n1'], 3);
    expect(r.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/x.ts', 'src/b.ts']);
    expect(r.files[1].lexRank).toBe(0); // came from a note, not find
  });

  it('skips test files, .md files, unindexed paths and duplicates', () => {
    const n = note('n1', ['tests/x.test.ts', 'README.md', 'src/gone.ts', 'src/a.ts', 'src/c.ts']);
    const r = promoteAnchors(result(['src/a.ts', 'src/b.ts'], [n]), idx, ['n1'], 3);
    expect(r.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/c.ts', 'src/b.ts']);
  });

  it('follows the shown order of the notes and ignores notes that were not shown', () => {
    const r = promoteAnchors(result(['src/a.ts'], [note('n1', ['src/b.ts']), note('n2', ['src/c.ts']), note('n3', ['src/x.ts'])]), idx, ['n2', 'n1'], 3);
    expect(r.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/c.ts', 'src/b.ts']);
  });

  it('returns the result unchanged when no anchor qualifies', () => {
    const r0 = result(['src/a.ts'], [note('n1', ['README.md'])]);
    expect(promoteAnchors(r0, idx, ['n1'], 3)).toBe(r0);
  });
});

describe('sharesAWord', () => {
  const root = mkdtempSync(join(tmpdir(), 'cs-recall-'));
  mkdirSync(join(root, 'notes'));
  const write = (id: string, body: string) => { writeFileSync(join(root, 'notes', `${id}.md`), body); return note(id, [], `notes/${id}.md`); };

  it('keeps a note sharing a word, plural-folded, and drops one sharing none', () => {
    const ns = [write('blog', '# Blog post\nThe blog chain is hand-kept.'), write('keeper', '# Keeper\nPatches the index on change.')];
    expect([...sharesAWord(root, 'the blogs in August read like slop', ns)]).toEqual(['blog']);
  });

  it('matches split identifiers in the note (camelCase) against the prompt', () => {
    const ns = [write('mgr', '# IndexManager\nrunKeeper owns the patchThreshold.')];
    expect(sharesAWord(root, 'where is the patch threshold decided', ns).has('mgr')).toBe(true);
  });

  it('keeps a note whose file cannot be read', () => {
    expect(sharesAWord(root, 'anything about the keeper', [note('missing', [], 'notes/missing.md')]).has('missing')).toBe(true);
  });
});
