/**
 * The keeper's `index.symbolEdges`, packed into columns: a big repo has hundreds of thousands of edges (216k on JMRI),
 * and one object plus two `path#symbol` strings per edge cost ~21 MB of heap held all day for data only a patch and a
 * save read.
 *
 * An endpoint ref is split at its first '#': the part before it is a number into `heads`, the part after it is the
 * symbol's own name string (shared with the light file's symbols), or null when the ref has no '#' (a file id, or a
 * bare class name). Joining the two gives back the exact ref, whatever it was. Edge order is kept: it is the order
 * `gs` lists callers in. Iterating yields plain SymbolEdge objects, made on demand and not kept.
 *
 * Only the paged index uses it. Everything else has a SymbolEdge[].
 */
import type { SymbolEdge, SymbolEdgeList } from '../types.js';
import { SYMBOL_EDGE_TYPES, type SymRef } from './codec.js';

type Name = string | null;

export class SymbolEdgeTable implements SymbolEdgeList {
  length = 0;
  /** Distinct ref heads. A head no edge uses any more stays: one string per file ever seen. */
  private readonly heads: string[] = [];
  private readonly headNo = new Map<string, number>();
  private fromHead = new Int32Array(1024);
  private toHead = new Int32Array(1024);
  private line = new Uint32Array(1024);
  private type = new Uint8Array(1024);
  private readonly fromName: Name[] = [];
  private readonly toName: Name[] = [];

  push(e: SymbolEdge): number {
    const f = splitRef(e.from), t = splitRef(e.to);
    return this.add(f[0], f[1], t[0], t[1], SYMBOL_EDGE_TYPES.indexOf(e.type), e.line ?? 0);
  }

  /** Append an edge whose refs are already split (the load path: no `path#symbol` string is ever built). */
  add(fromHead: string, fromName: Name, toHead: string, toName: Name, type: number, line: number): number {
    const i = this.length;
    if (i === this.type.length) this.resize(Math.ceil(i * 1.25));
    this.fromHead[i] = this.numberOf(fromHead);
    this.toHead[i] = this.numberOf(toHead);
    this.fromName[i] = fromName;
    this.toName[i] = toName;
    this.type[i] = type;
    this.line[i] = line;
    return ++this.length;
  }

  /** Remove every edge whose `end` is the file or one of its symbols (`fileId` or `fileId#…`), keeping the order. */
  dropFile(end: 'from' | 'to', fileId: string): void {
    const heads = end === 'from' ? this.fromHead : this.toHead;
    const names = end === 'from' ? this.fromName : this.toName;
    let hit: (i: number) => boolean;
    if (fileId.includes('#')) {
      // such a path spans the split, so compare the joined refs
      const prefix = fileId + '#';
      hit = (i) => { const ref = joinRef(this.heads[heads[i]], names[i]); return ref === fileId || ref.startsWith(prefix); };
    } else {
      const no = this.headNo.get(fileId);
      if (no === undefined) return;
      hit = (i) => heads[i] === no;
    }
    let w = 0;
    for (let r = 0; r < this.length; r++) {
      if (hit(r)) continue;
      if (w !== r) {
        this.fromHead[w] = this.fromHead[r];
        this.toHead[w] = this.toHead[r];
        this.fromName[w] = this.fromName[r];
        this.toName[w] = this.toName[r];
        this.type[w] = this.type[r];
        this.line[w] = this.line[r];
      }
      w++;
    }
    this.length = this.fromName.length = this.toName.length = w;
  }

  at(i: number): SymbolEdge {
    const line = this.line[i];
    return {
      from: joinRef(this.heads[this.fromHead[i]], this.fromName[i]),
      to: joinRef(this.heads[this.toHead[i]], this.toName[i]),
      type: SYMBOL_EDGE_TYPES[this.type[i]],
      ...(line !== 0 ? { line } : {}),
    };
  }

  *[Symbol.iterator](): IterableIterator<SymbolEdge> {
    for (let i = 0; i < this.length; i++) yield this.at(i);
  }

  /** Edge `i`'s endpoint through `encode`, without joining the ref first. */
  encodeEnd(i: number, end: 'from' | 'to', encode: (head: string, name: Name) => SymRef): SymRef {
    return end === 'from'
      ? encode(this.heads[this.fromHead[i]], this.fromName[i])
      : encode(this.heads[this.toHead[i]], this.toName[i]);
  }
  typeAt(i: number): number { return this.type[i]; }
  lineAt(i: number): number { return this.line[i]; }

  private numberOf(head: string): number {
    let n = this.headNo.get(head);
    if (n === undefined) { n = this.heads.length; this.heads.push(head); this.headNo.set(head, n); }
    return n;
  }

  private resize(capacity: number): void {
    const grow = <T extends Int32Array | Uint32Array | Uint8Array>(next: T, old: T): T => { next.set(old); return next; };
    this.fromHead = grow(new Int32Array(capacity), this.fromHead);
    this.toHead = grow(new Int32Array(capacity), this.toHead);
    this.line = grow(new Uint32Array(capacity), this.line);
    this.type = grow(new Uint8Array(capacity), this.type);
  }
}

export function splitRef(ref: string): [head: string, name: Name] {
  const h = ref.indexOf('#');
  return h === -1 ? [ref, null] : [ref.slice(0, h), ref.slice(h + 1)];
}

export function joinRef(head: string, name: Name): string {
  return name === null ? head : `${head}#${name}`;
}
