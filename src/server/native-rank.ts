/**
 * The Rust find ranker (crates/find, napi-rs). It ranks from the keeper's cache on its own (paths + symbol names), so a
 * caller can start it BEFORE loading the index and overlap the two. Ships prebuilt for every supported platform inside
 * the npm package under native/; there is no TypeScript fallback, so a missing binary is a clear error, not a slow path.
 */
import { CACHE_VERSION } from '../constants.js';

interface RawRankOutput {
  terms: string[];
  empty?: string;
  paths: string[];
  termIdx: Uint32Array;
  offsets: Uint32Array;
  generation?: number;
  loadMs: number;
  rankMs: number;
}

export type NativeRanking =
  | { empty: 'no-terms' | 'no-match'; terms: string[]; generation?: number }
  | { terms: string[]; ranked: [string, Set<string>][]; generation?: number; loadMs: number; rankMs: number };

type Binding = {
  rank: (root: string, cacheDir: string, query: string, cacheVersion: string, threads?: number) => Promise<unknown>;
  coverage: (root: string, cacheDir: string, terms: string[], cacheVersion: string, threads?: number) => Promise<unknown>;
};
let binding: Promise<Binding> | null = null;

function load(): Promise<Binding> {
  // native/ sits at the package root: ../../native from both src/server and dist/server
  binding ??= import(new URL('../../native/index.js', import.meta.url).href).catch((e: unknown) => {
    binding = null;
    throw new Error(
      `coldstart: the find ranker's native binary did not load for ${process.platform}-${process.arch} ` +
      `(${String((e as Error)?.message ?? e).split('\n')[0]}). Reinstall coldstart (npm i -g @cstart/coldstart); ` +
      `installs with --omit=optional or --ignore-scripts are fine, a platform outside macOS/Linux/Windows x64+arm64 is not supported.`,
    );
  }) as Promise<Binding>;
  return binding;
}

/** Rank `query` over the cache in `cacheDir` (the REPO's cache dir, getCacheDir(root, base)). */
export async function nativeRank(root: string, cacheDir: string, query: string): Promise<NativeRanking> {
  const b = await load();
  return decode((await b.rank(root, cacheDir, query, CACHE_VERSION)) as RawRankOutput);
}

/** Like nativeRank, but over `terms` matched exactly as given (no term parsing): the files containing each one in
 *  body, path or symbol names. The keeper's absence-note re-check (src/kb/notes-index.ts). */
export async function nativeCoverage(root: string, cacheDir: string, terms: string[]): Promise<NativeRanking> {
  const b = await load();
  return decode((await b.coverage(root, cacheDir, terms, CACHE_VERSION)) as RawRankOutput);
}

function decode(r: RawRankOutput): NativeRanking {
  if (r.empty === 'no-terms' || r.empty === 'no-match') return { empty: r.empty, terms: r.terms, generation: r.generation };
  const ranked: [string, Set<string>][] = new Array(r.paths.length);
  for (let i = 0; i < r.paths.length; i++) {
    const s = new Set<string>();
    for (let j = r.offsets[i]; j < r.offsets[i + 1]; j++) s.add(r.terms[r.termIdx[j]]);
    ranked[i] = [r.paths[i], s];
  }
  return { terms: r.terms, ranked, generation: r.generation, loadMs: r.loadMs, rankMs: r.rankMs };
}

/**
 * Rankings started before the caller had the index (prestartRank), keyed by cache dir + query. The CLI readers start
 * the Rust ranker first and load the index meanwhile: the ranker reads only paths + symbol names from the cache, so
 * the two overlap (JMRI 750 → 400 ms in the step-0 trial). rankFiles takes the one matching its query, once.
 */
const started = new Map<string, Promise<NativeRanking>>();
const key = (cacheDir: string, query: string): string => cacheDir + '\0' + query;

export function prestartRank(root: string, cacheDir: string, query: string): void {
  const p = nativeRank(root, cacheDir, query);
  p.catch(() => undefined); // no cache yet / no binary: rankFiles reruns it and reports the error itself
  started.set(key(cacheDir, query), p);
}

export function takePrestarted(cacheDir: string, query: string): Promise<NativeRanking> | undefined {
  const k = key(cacheDir, query);
  const p = started.get(k);
  started.delete(k);
  return p;
}
