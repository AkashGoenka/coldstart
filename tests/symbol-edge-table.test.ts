// The keeper's packed symbolEdges must behave exactly like the SymbolEdge[] every other index holds: same refs, same
// order, same edges removed — including refs whose file path itself contains a '#'.
import { describe, it, expect } from 'vitest';
import { SymbolEdgeTable } from '../src/cache/symbol-edge-table.js';
import type { SymbolEdge } from '../src/types.js';

const EDGES: SymbolEdge[] = [
  { from: 'a.ts#run', to: 'b.ts#go', type: 'calls', line: 12 },
  { from: 'a.ts#Sub', to: 'Base', type: 'extends' },               // bare class name
  { from: 'b.ts', to: 'b.ts#go', type: 'exports' },                // bare file id
  { from: 'b.ts#go', to: 'a.ts#run', type: 'calls', line: 3 },
  { from: 'b.ts#go', to: 'dir/c#d.ts#x', type: 'calls', line: 4 }, // '#' in the path
  { from: 'dir/c#d.ts#x', to: 'a.ts#run', type: 'calls', line: 5 },
  { from: 'dir/c#d.ts', to: 'dir/c#d.ts#x', type: 'exports' },
  { from: 'dir/c#z.ts#y', to: 'a.ts#', type: 'calls', line: 1 },   // same head as the one above; empty name
  { from: 'aa.ts#run', to: '#odd', type: 'implements' },
];
const filled = (edges = EDGES): SymbolEdgeTable => { const t = new SymbolEdgeTable(); edges.forEach((e) => t.push(e)); return t; };

describe('SymbolEdgeTable', () => {
  it('gives back every edge exactly, in order', () => {
    expect([...filled()]).toEqual(EDGES);
    expect(filled().length).toBe(EDGES.length);
  });

  it('drops the edges the array filter drops, keeps the order, and can be appended to after', () => {
    const ids = ['a.ts', 'b.ts', 'aa.ts', 'dir/c#d.ts', 'dir/c#z.ts', 'dir/c', 'Base', 'missing.ts'];
    for (const end of ['from', 'to'] as const) for (const id of ids) {
      const t = filled();
      t.dropFile(end, id);
      const kept = EDGES.filter((e) => e[end] !== id && !e[end].startsWith(id + '#'));
      expect([...t], `${end} ${id}`).toEqual(kept);
      t.push(EDGES[0]);
      expect([...t], `${end} ${id} + push`).toEqual([...kept, EDGES[0]]);
    }
  });

  it('grows past its first capacity', () => {
    const many = Array.from({ length: 5000 }, (_v, i): SymbolEdge => ({ from: `f${i % 70}.ts#s${i}`, to: `f${i % 9}.ts#t`, type: 'calls', line: i + 1 }));
    expect([...filled(many)]).toEqual(many);
  });
});
