/**
 * Same-file call qualification for extractors whose methods are named
 * "Class.method" (Python, Ruby, Java).
 *
 * buildSymbolEdges only resolves a bare callee against the exports of the
 * files a file IMPORTS, so a call to a method of the same file (`self.x()`,
 * `this.x()`, Ruby's implicit-self `x()`) never became a caller edge. The
 * extractor is the only place that still sees the call's receiver, so it
 * qualifies those calls to "fileId#Class.method" here, the way ts-parser
 * already does for TS/JS.
 *
 * Precision rule: only receivers that provably mean "this object" are
 * resolved against the enclosing class. `obj.filter()` / `self.query.filter()`
 * stay bare (receiver type unknown) and go through the cross-file pass as before.
 */
import type { CallSite, CallRecv, SymbolNode } from '../../types.js';

/** First-seen call site per (receiver kind, name). */
export type CallCollector = Map<string, CallSite>;

export function addCall(m: CallCollector, name: string, line: number, recv: CallRecv): void {
  const key = recv + '\0' + name;
  if (!m.has(key)) m.set(key, { name, line, recv });
}

/** Collector → CallSite[] (receiver kept for qualifyLocalCalls). `exclude` drops
 *  calls named like the enclosing method itself (recursion / overload chains). */
export function callsFromCollector(m: CallCollector, exclude?: string): CallSite[] {
  const out: CallSite[] = [];
  for (const c of m.values()) {
    if (exclude && c.name === exclude) continue;
    out.push(c);
  }
  return out;
}

export interface LocalCallRules {
  /** A bare `m()` may be a method of the enclosing class (Ruby implicit self, Java implicit this). */
  bareInClass: boolean;
  /** Java: a bare call inside a nested class may target an enclosing class's method. */
  bareOuterClasses: boolean;
  /** Receivers for which an exact symbol-name match (top-level function/class) is tried. */
  exactRecv: ReadonlySet<CallRecv>;
  /** Member separator in symbol names: '.' (default) or '::' (Rust, C++). */
  sep?: string;
  /** C++: one class can be named `ns::Cls` and `Cls` in the same file (in-class
   *  members drop the namespace; tree-sitter error recovery can drop a
   *  `namespace {}`), so after `<cls>::m` the other spelling is tried (a longer
   *  one only when exactly one symbol has it), before walking out to `ns::m`. */
  classSuffixes?: boolean;
  /** C++: an unresolved bare `X(args)` is tried as the constructor `X::X`. */
  ctorCalls?: boolean;
}

/** "Class.method" → "Class"; Ruby "Mod::C.self.m" → "Mod::C.self"; Java "Outer.Inner.m" → "Outer.Inner";
 *  Rust "Svc::run" (kind function) → "Svc". */
function enclosingClass(sym: SymbolNode, sep: string): string | null {
  if (sym.kind !== 'method' && sym.kind !== 'function') return null;
  const i = sym.name.lastIndexOf(sep);
  return i > 0 ? sym.name.slice(0, i) : null;
}

/**
 * Rewrite each symbol's calls: same-file targets become their symbol id
 * ("fileId#Class.method"), everything else keeps its bare name. Drops the
 * transient `recv` field, de-dupes by final name (lowest line wins) and drops
 * a call that resolves to the calling symbol itself (recursion is not a caller).
 */
export function qualifyLocalCalls(symbols: SymbolNode[], rules: LocalCallRules): SymbolNode[] {
  const idByName = new Map<string, string>();
  for (const s of symbols) if (!idByName.has(s.name)) idByName.set(s.name, s.id);

  const sep = rules.sep ?? '.';
  // classSuffixes: "Cls::m" → the one symbol named "<prefix>::Cls::m" (null = several, never guessed)
  const bySuffix = new Map<string, string | null>();
  if (rules.classSuffixes) {
    for (const s of symbols) {
      for (let i = s.name.indexOf(sep); i > 0; i = s.name.indexOf(sep, i + sep.length)) {
        const suf = s.name.slice(i + sep.length);
        if (!suf.includes(sep)) break; // a bare name is not a class member
        const prev = bySuffix.get(suf);
        bySuffix.set(suf, prev === undefined || prev === s.id ? s.id : null);
      }
    }
  }
  return symbols.map(sym => {
    const cls = enclosingClass(sym, sep);
    const resolveName = (name: string, recv: CallRecv): string | undefined => {
      if (cls && (recv === 'self' || (recv === 'bare' && rules.bareInClass))) {
        const hit = idByName.get(`${cls}${sep}${name}`);
        if (hit) return hit;
        if (rules.classSuffixes) {
          // the same class written with more namespace (`ns::Cls::m` from `Cls`) …
          const longer = bySuffix.get(`${cls}${sep}${name}`);
          if (longer) return longer;
          // … or with less (`Cls::m` from `ns::Cls`)
          for (let i = cls.indexOf(sep); i > 0; i = cls.indexOf(sep, i + sep.length)) {
            const alias = idByName.get(`${cls.slice(i + sep.length)}${sep}${name}`);
            if (alias) return alias;
          }
        }
        if (recv === 'bare' && rules.bareOuterClasses) {
          let p = cls;
          for (let i = p.lastIndexOf(sep); i > 0; i = p.lastIndexOf(sep)) {
            p = p.slice(0, i);
            const outer = idByName.get(`${p}${sep}${name}`);
            if (outer) return outer;
          }
        }
      }
      if (rules.exactRecv.has(recv)) return idByName.get(name);
      return undefined;
    };
    const resolve = (c: CallSite): string | undefined => {
      const recv = c.recv ?? 'other';
      const hit = resolveName(c.name, recv);
      // C++ `X(args)` with no function X here: a constructor `X::X` defined in this file.
      if (!hit && rules.ctorCalls && recv === 'bare') return resolveName(`${c.name}${sep}${c.name}`, recv);
      return hit;
    };

    const out = new Map<string, CallSite>();
    for (const c of sym.calls) {
      const target = resolve(c);
      if (target === sym.id) continue;
      const name = target ?? c.name;
      const prev = out.get(name);
      if (!prev) out.set(name, { name, line: c.line });
      else if (c.line < prev.line) prev.line = c.line;
    }
    return { ...sym, calls: [...out.values()] };
  });
}

export const ALL_RECV: ReadonlySet<CallRecv> = new Set<CallRecv>(['bare', 'self', 'other']);
