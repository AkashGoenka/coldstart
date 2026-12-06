/**
 * The retrieval engine: ONE call that returns the relevant notes AND files for any text. Every entry point (prompt
 * hook, `find`, `kb search`, the grep nudge) is meant to call this; today only `coldstart retrieve` does, so it can be
 * evaluated before any user-facing surface switches (plan: docs/unified-retrieval-plan.md, step 2).
 *
 * It RANKS; it never decides whether to show anything (that is the gate's job, built on top later).
 *
 * Notes: EmbeddingGemma 2 (q4) cosine on vectors CENTRED on the mean of the active note vectors — the measured best
 *   ranker. BM25+embedding fusion was measured and gave no gain (recall ledger), so BM25 is only a FALLBACK: for the
 *   whole list when the query can't be embedded, and for the notes the daemon hasn't embedded yet (appended after
 *   the embedded ones; step 0 of the plan replaces that with the note's last stored vector).
 *   Prompt mode embeds the prompt plus the previous exchange (the ledger's only proven query gain), with the longer
 *   cuts measured 2026-11-29 (prev prompt 1200+300, reply 300+900: right note in top 3 147 → 165/248).
 * Files: find's own ranking (rankFiles, src/server/find.ts) + the embedding re-rank of its top 25
 *   (src/embedder/rerank.ts, weights fit on arches/jmri). Prompt mode reduces the prompt to find terms
 *   (hooks/prompt-terms.mjs) and embeds the full prompt, exactly as prompt-time file injection does today.
 * Dedup: items already shown this session are dropped and the next item of the SAME ranked list moves up.
 *
 * Readers never build: a missing vector is never embedded here; the daemon is nudged and the item degrades.
 */
import type { CodebaseIndex } from '../types.js';
import type { FoldedNote } from '../kb/types.js';
import { loadAll } from '../kb/store.js';
import { stampAnchors, anchorsAllMissing } from '../kb/freshness.js';
import { NOTES_REL } from '../kb/raw-log.js';
import { kbSearch } from '../kb/search.js';
import { rankFiles, type FileRanking } from '../server/find.js';
import { prefetchQueryVec } from '../embedder/rerank.js';
import { isVendorOrMinified } from '../indexer/vendor.js';
import { embedderDisabled, embedderOff, embedTexts, ensureEmbedder, notifyEmbedder, repoCacheDir, waitForEmbedder } from '../../hooks/embed-client.mjs';
import { TOKEN_CAPS } from '../../hooks/embed-recipe.mjs';
import { notesWithVectors, rankNotes, type Turn } from '../../hooks/session-facts.mjs';
import { reducePrompt } from '../../hooks/prompt-terms.mjs';

export type RetrieveMode = 'prompt' | 'find' | 'search';

export interface RetrieveRequest {
  text: string;
  /** prompt = a user's prompt (history-aware query, reduced find terms); find/search = an agent's terms. */
  mode: RetrieveMode;
  /** prompt mode: the previous exchange (the latest prior turn whose prompt differs from this one). */
  prev?: { prompt: string; reply: string };
  /** Note ids / repo-relative file paths already shown this session — dropped, the next item moves up. */
  shownNotes?: Iterable<string>;
  shownFiles?: Iterable<string>;
  maxNotes?: number;
  maxFiles?: number;
  /** Include test files in the file list (find --tests). */
  tests?: boolean;
  /** <repo cache dir> override (the dir holding vectors/), as find's --cache-dir resolves it. */
  cacheDir?: string;
  /** How long to wait for a cold daemon to load the model (the hook can't wait long; an eval can). */
  coldWaitMs?: number;
  /** Per-request embed budget once the daemon is up. */
  embedBudgetMs?: number;
  /** History cuts (head + tail chars) — defaults are the 2026-11-29 measured longer cuts. */
  cuts?: Partial<QueryCuts>;
}

export interface QueryCuts { prevPrompt: [number, number]; prevReply: [number, number]; prompt: [number, number] }
export const DEFAULT_CUTS: QueryCuts = { prevPrompt: [1200, 300], prevReply: [300, 900], prompt: [600, 200] };

export interface RetrievedNote {
  id: string;
  title: string;
  type: string;
  /** the note file, repo-relative — what a surface prints as `→ open:` */
  path: string;
  anchors: string[];
  /** embedding: centred cosine; bm25: BM25 score (not comparable across sources) */
  score: number;
  /** embedding only: raw cosine (the gate's `top` feature) */
  raw?: number;
  source: 'embedding' | 'bm25';
}

export interface RetrievedFile {
  path: string;
  /** position in find's lexical order (1-based) before any re-rank */
  lexRank: number;
  lexScore: number;
}

export interface RetrieveResult {
  mode: RetrieveMode;
  /** exactly what was embedded for notes, and the terms find ranked files with */
  query: { notes: string; fileTerms: string[] };
  notes: RetrievedNote[];
  files: RetrievedFile[];
  state: {
    notes: { active: number; withVec: number; /** of withVec: edited notes on their previous vector */ staleVec?: number; ranker: 'embedding' | 'bm25' | 'none'; reason?: string };
    files: { ranker: 'reranked' | 'lexical' | 'none'; reason?: string; pool?: number; withVec?: number; weight?: number };
  };
  ms: { notes: number; files: number; total: number };
}

const sq = (x: string): string => x.replace(/\s+/g, ' ').trim();
const ht = (x: string, [h, t]: [number, number]): string => { x = sq(x); return x.length <= h + t ? x : `${x.slice(0, h)} […] ${x.slice(-t)}`; };

/** The note query: the gate's "H1" format (dev:/agent: lines) with configurable cuts. */
export function notesQuery(req: Pick<RetrieveRequest, 'text' | 'mode' | 'prev' | 'cuts'>): string {
  if (req.mode !== 'prompt') return sq(req.text);
  const c = { ...DEFAULT_CUTS, ...req.cuts };
  const prev = req.prev && req.prev.prompt.trim() !== req.text.trim() ? req.prev : undefined;
  return [
    ...(prev ? [`dev: ${ht(prev.prompt, c.prevPrompt)}`, `agent: ${ht(prev.reply, c.prevReply)}`] : []),
    `dev: ${ht(req.text, c.prompt)}`,
  ].join('\n');
}

/** The previous exchange from parsed transcript turns, as the gate picks it (a re-sent prompt is not context). */
export function prevExchange(prompt: string, turns: Turn[]): { prompt: string; reply: string } | undefined {
  const p = prompt.trim();
  const t = [...turns].reverse().find((x) => x.prompt.trim() !== p);
  return t ? { prompt: t.prompt, reply: t.reply } : undefined;
}

/** One query vector; a daemon that is down is spawned and given coldWaitMs to load the model. */
async function embedQuery(text: string, role: 'note_query' | 'code_query', coldWaitMs: number, budgetMs: number): Promise<{ vec?: Float32Array; why?: string }> {
  const ask = (ms: number) => embedTexts([text.slice(0, TOKEN_CAPS[role] * 8)], role, { connectMs: 200, budgetMs: ms });
  const t0 = Date.now();
  let v = await ask(budgetMs);
  if (v) return { vec: v[0] };
  if (Date.now() - t0 > 1000) return { why: 'embedder-busy' };
  const st = await ensureEmbedder({ optIn: false });
  if (st === 'disabled' || st === 'cooldown' || st === 'error') return { why: `embedder-${st}` };
  if (!(await waitForEmbedder(coldWaitMs))) return { why: 'embedder-cold' };
  v = await ask(budgetMs);
  return v ? { vec: v[0] } : { why: 'embedder-no-answer' };
}

const noteOut = (n: FoldedNote, score: number, source: RetrievedNote['source'], raw?: number): RetrievedNote => ({
  id: n.id, title: n.title, type: n.type, path: `${NOTES_REL}/${n.id}.md`, anchors: n.anchors.map((a) => a.path),
  score: +score.toFixed(4), ...(raw !== undefined ? { raw: +raw.toFixed(4) } : {}), source,
});

async function retrieveNotes(root: string, req: RetrieveRequest, query: string, cacheDir: string): Promise<{ notes: RetrievedNote[]; state: RetrieveResult['state']['notes'] }> {
  const max = req.maxNotes ?? 3;
  const shown = new Set(req.shownNotes ?? []);
  const { notes: all } = loadAll(root);
  // Eligible = what recall may show: active, and its subject still exists on this branch (lessons are exempt).
  const byId = new Map<string, FoldedNote>();
  for (const n of all) {
    if (n.status !== 'active') continue;
    if (n.type !== 'lesson' && n.anchors.length && anchorsAllMissing(stampAnchors(root, n.anchors))) continue;
    byId.set(n.id, n);
  }
  if (!byId.size) return { notes: [], state: { active: 0, withVec: 0, ranker: 'none', reason: 'no-notes' } };

  const bm25 = async (onlyIds?: Set<string>): Promise<RetrievedNote[]> => {
    // hook-mode scoring (title + prose, no anchors: measured better for prose prompts), no margin gate
    const r = await kbSearch(root, query, { strongOnly: req.mode === 'prompt', noMarginGate: true, noMissLog: true, maxResults: 1e9 });
    return r.hits.filter((h) => byId.has(h.note.id) && (!onlyIds || onlyIds.has(h.note.id)))
      .map((h) => noteOut(byId.get(h.note.id)!, h.score, 'bm25'));
  };
  const page = (list: RetrievedNote[]) => list.filter((n) => !shown.has(n.id)).slice(0, max);

  let ready: ReturnType<typeof notesWithVectors>['ready'] = [], missing: ReturnType<typeof notesWithVectors>['missing'] = [];
  if (!embedderOff()) ({ ready, missing } = notesWithVectors(root, cacheDir));
  ready = ready.filter((n) => byId.has(n.id));
  missing = missing.filter((n) => byId.has(n.id));
  // edited notes ride on their previous vector (counted, not hidden) until the daemon re-embeds them
  const stale = ready.filter((n) => n.fallback).length;
  const base = { active: byId.size, withVec: ready.length, ...(stale ? { staleVec: stale } : {}) };
  if (missing.length || stale) void notifyEmbedder('notes-changed', root, cacheDir, {}, { optIn: false }).catch(() => undefined);
  if (embedderOff()) return { notes: page(await bm25()), state: { ...base, ranker: 'bm25', reason: 'embedder-off' } };
  if (ready.length < 2) return { notes: page(await bm25()), state: { ...base, ranker: 'bm25', reason: 'no-vectors' } };

  const q = await embedQuery(query, 'note_query', req.coldWaitMs ?? 2500, req.embedBudgetMs ?? 3000);
  if (!q.vec) return { notes: page(await bm25()), state: { ...base, ranker: 'bm25', reason: q.why } };
  const ranked = rankNotes(q.vec, ready).map((x) => noteOut(byId.get(x.n.id)!, x.c, 'embedding', x.r));
  const tail = missing.length ? await bm25(new Set(missing.map((n) => n.id))) : [];
  return {
    notes: page([...ranked, ...tail]),
    state: { ...base, ranker: 'embedding', ...(missing.length ? { reason: `missing-vectors(${missing.length})` } : {}) },
  };
}

/** The file query a prompt-mode request ranks: the prompt reduced to its terms (null text → find mode, the text as
 *  is). Exported so the recall CLI can start the Rust ranker on the same query before the index loads. */
export function promptFileQuery(text: string | null): { skip: true; terms: string[] } | { skip: false; query: string } | null {
  if (text === null) return null;
  const r = reducePrompt(text);
  return r.skip ? { skip: true, terms: r.terms } : { skip: false, query: r.terms.slice(0, 40).join(' ') };
}

async function retrieveFiles(index: CodebaseIndex, root: string, req: RetrieveRequest, cacheDir: string, queryVec?: Promise<Float32Array | null>): Promise<{ terms: string[]; files: RetrievedFile[]; state: RetrieveResult['state']['files']; ranking?: FileRanking }> {
  const max = req.maxFiles ?? 3;
  const shown = new Set(req.shownFiles ?? []);
  const q = promptFileQuery(req.mode === 'prompt' ? req.text : null);
  if (q && q.skip) return { terms: q.terms, files: [], state: { ranker: 'none', reason: 'few-terms' } };
  const terms = q ? q.query : req.text;
  const fr = await rankFiles(index, root, terms, {
    ...(req.mode === 'prompt' ? { embedQuery: req.text } : {}),
    cacheDir, rerankBudgetMs: req.embedBudgetMs ?? 800, ...(queryVec ? { queryVec } : {}),
  });
  if ('empty' in fr) return { terms: fr.terms, files: [], state: { ranker: 'none', reason: fr.empty } };
  const lexPos = new Map<string, number>();
  // Rust's order IS the score-then-path sort (tests/native-rank.test.ts); re-sorting here scored every ranked file
  // (7-16k on JMRI) for 50-125 ms per first prompt, to place the 3 shown ones
  fr.lexRanked.forEach(([rel], i) => lexPos.set(rel, i + 1));
  const files = fr.ranked
    .map(([rel]) => rel)
    // prompt mode hides .md: broad docs (CHANGELOG, CLAUDE.md) match any prose prompt's nouns and crowd out code
    // (v-recall1 first prompts, gold file in top 3: real 9→14/40, Arches 10→11/14, coldstart onboarding unchanged)
    .filter((rel) => { const f = index.files.get(rel)!; return (req.tests || !f.isTestFile) && !isVendorOrMinified(rel, f) && !shown.has(rel) && !(req.mode === 'prompt' && /\.md$/i.test(rel)); })
    .slice(0, max)
    .map((rel) => ({ path: rel, lexRank: lexPos.get(rel)!, lexScore: +fr.score(rel).toFixed(4) }));
  const why = fr.rerankW <= 0 ? 'identifier-query' : embedderDisabled() ? 'embedder-not-opted-in' : 'rerank-unavailable';
  return {
    terms: fr.terms, files, ranking: fr,
    state: fr.rr
      ? { ranker: 'reranked', pool: fr.rr.pool, withVec: fr.rr.withVec, weight: fr.rerankW }
      : { ranker: 'lexical', reason: why },
  };
}

/** The file ranking behind a result's files, for callers that render find's blocks for them (prompt-time recall)
 *  without a second scan. A side table, not a field: RetrieveResult is printed as JSON (`retrieve --json`). */
export const rankingOf = new WeakMap<RetrieveResult, FileRanking>();

/** The code index, or a promise of it: a caller still loading the index (prompt-time recall) passes the promise, so
 *  the notes and the files' query vector go to the daemon while the index loads instead of after it. */
export type IndexArg = CodebaseIndex | null | Promise<CodebaseIndex | null>;

/** Notes + files for one text. `index` = the code index (null → no files, e.g. no cache yet). */
export async function retrieve(root: string, index: IndexArg, req: RetrieveRequest): Promise<RetrieveResult> {
  const t0 = Date.now();
  const cacheDir = req.cacheDir ?? repoCacheDir(root);
  const nq = notesQuery(req);
  // Notes and files run CONCURRENTLY: the notes' daemon round trip (~100 ms on a warm daemon) waits on a socket while
  // the files' scan works, instead of before it. On a cold daemon the notes call still spawns it first, and the files'
  // re-rank asks again if its early request found no daemon. COLDSTART_RETRIEVE_SERIAL=1 = notes, then files (A/B).
  const timed = async <T>(p: () => Promise<T>): Promise<[T, number]> => { const s = Date.now(); const v = await p(); return [v, Date.now() - s]; };
  // Both daemon round trips start before the index is awaited: the files' re-rank vector is asked here, with the same
  // text and budget rankFiles would use, only when files will be ranked (an index is coming, the prompt has terms).
  const serial = process.env['COLDSTART_RETRIEVE_SERIAL'] === '1';
  const fq = req.mode === 'prompt' ? promptFileQuery(req.text) : null;
  const queryVec = index && fq && !fq.skip && !embedderDisabled() && !serial
    ? prefetchQueryVec(req.text, Math.max(req.embedBudgetMs ?? 800, 2500)) : undefined;
  const notesP = timed(() => retrieveNotes(root, req, nq, cacheDir));
  if (serial) await notesP;
  const filesP = timed(async () => {
    const idx = await index;
    return idx
      ? retrieveFiles(idx, root, req, cacheDir, queryVec)
      : { terms: [] as string[], files: [] as RetrievedFile[], state: { ranker: 'none' as const, reason: 'no-index' } as RetrieveResult['state']['files'] };
  });
  const [[n, msN], [f, msF]] = await Promise.all([notesP, filesP]);
  const res: RetrieveResult = {
    mode: req.mode,
    query: { notes: nq, fileTerms: f.terms },
    notes: n.notes, files: f.files,
    state: { notes: n.state, files: f.state },
    ms: { notes: msN, files: msF, total: Date.now() - t0 },
  };
  if ('ranking' in f && f.ranking) rankingOf.set(res, f.ranking);
  return res;
}
