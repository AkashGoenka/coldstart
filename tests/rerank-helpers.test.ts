/** find re-rank helpers (src/embedder/rerank.ts). Prompt-time file pointers moved to src/retrieve/recall.ts (tests/session-facts.test.ts). */
import { describe, it, expect, afterEach } from 'vitest';
import { queryShape, applyOrder, rerankTop } from '../src/embedder/rerank.js';

const saved = process.env.COLDSTART_EMBEDDER;
afterEach(() => { process.env.COLDSTART_EMBEDDER = saved; });

describe('find re-rank helpers', () => {
  it('queryShape: the pilot rule (≥ 40% identifier-like tokens → id)', () => {
    expect(queryShape('how does the keeper save the cache')).toBe('prose');
    expect(queryShape('buildRichPage collectCoverage find')).toBe('id');
    expect(queryShape('src/server/find.ts rerank')).toBe('id');
    expect(queryShape('MATCHED_SYM_CAP hub cap god file')).toBe('prose'); // 1/5 id-like
  });
  it('applyOrder: re-ranked pool first, the rest in original order', () => {
    const ranked = ['a', 'b', 'c', 'd', 'e'].map((p) => [p, 0] as const);
    expect(applyOrder(ranked, ([p]) => p, ['c', 'a', 'b']).map(([p]) => p)).toEqual(['c', 'a', 'b', 'd', 'e']);
  });
  it('applyOrder: files outside the pool (tests under find --tests) keep their exact slot (B2)', () => {
    const ranked = ['a', 'T1', 'b', 'c', 'T2', 'd'].map((p) => [p, 0] as const);
    expect(applyOrder(ranked, ([p]) => p, ['c', 'b', 'a']).map(([p]) => p)).toEqual(['c', 'T1', 'b', 'a', 'T2', 'd']);
  });
  it('rerankTop: embedder off → null (today\'s order kept)', async () => {
    process.env.COLDSTART_EMBEDDER = '0';
    const r = await rerankTop({ files: new Map() } as any, '/nonexistent', ['a', 'b'], { weight: 1.5, queryText: 'x' });
    expect(r).toBeNull();
  });
});
