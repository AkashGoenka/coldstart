/**
 * The agent-facing `kb search` page: notes AND code files for one question (CLI `kb search` + MCP `kb_search`, same
 * output). Hook mode and the gate's `--ids` path do NOT come here; they stay on kbSearch directly.
 *
 * Why this shape (eval-ask1, ~/coldstart-rag/results/eval-ask1-2026-11-29, 70 real grep/find moments, questions
 * written per moment):
 * - Files: the question goes through the retrieve engine in PROMPT mode, i.e. it is cut to key terms before find's
 *   lexical ranking (a raw question fed to find: 23/70 in top 3 vs 41 today) and its full text drives the embedding
 *   re-rank (49/70). Without the re-rank (embedder not opted in) it is 39/70, no gain: the re-rank IS the gain.
 * - Notes: RRF of the embedding ranking and today's BM25 ranking (36/45 vs find Summary 34, BM25 alone 35, embeddings
 *   alone 33: within noise). Fused because agents still pass bare identifiers, where embeddings alone lose
 *   (v-find1: 9 lost / 0 won).
 */
import type { CodebaseIndex } from '../types.js';
import { retrieve, type RetrieveResult, type RetrievedFile } from '../retrieve/index.js';
import { kbSearch, renderResultsPage, type KbSearchResult } from './search.js';
import { notebookExists, logMetric } from './store.js';
import { queryShape } from '../embedder/rerank.js';
import type { KbNotesIndex } from './notes-index.js';

const RRF_K = 60;
const POOL = 20;
export const ASK_MAX_FILES = 5;

export interface AskOptions {
  notesIndex?: KbNotesIndex | null;
  maxNotes?: number;
  maxFiles?: number;
  excludeIds?: Set<string>;
  /** which surface asked, for ask-log */
  surface?: 'cli' | 'mcp';
}

export interface AskResult {
  query: string;
  notes: KbSearchResult | null; // null = no notebook in this repo
  files: (RetrievedFile & { defines: string[] })[];
  /** what ranked what, for the log and --json */
  state: { notes: string; files: RetrieveResult['state']['files']; bm25: string[]; embedding: string[]; fused: string[] };
  ms: number;
}

function rrf(lists: string[][], max: number): string[] {
  const s = new Map<string, number>();
  for (const l of lists) l.forEach((id, i) => s.set(id, (s.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  return [...s].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id).slice(0, max);
}

export async function kbAsk(root: string, index: CodebaseIndex | null, query: string, o: AskOptions = {}): Promise<AskResult> {
  const t0 = Date.now();
  const maxNotes = o.maxNotes ?? 8;
  const hasNb = notebookExists(root);
  const bm = hasNb
    ? await kbSearch(root, query, { notesIndex: o.notesIndex, source: 'tool', maxResults: POOL, excludeIds: o.excludeIds })
    : null;
  // A names-only query (agents following older guidance pass bare identifiers): the embedding of a bare token means
  // nothing (v-find1: 9 lost / 0 won) and always returns SOMETHING, and prompt mode drops a < 2-term query outright.
  // So it gets today's behaviour: BM25 notes + find-mode (lexical) files.
  const names = queryShape(query) === 'id';
  const maxFiles = o.maxFiles ?? ASK_MAX_FILES;
  let r = await retrieve(root, index, {
    text: query, mode: names ? 'find' : 'prompt', maxNotes: hasNb && !names ? POOL : 0, maxFiles,
    shownNotes: o.excludeIds,
  });
  if (!names && r.state.files.reason === 'few-terms') {
    const f = await retrieve(root, index, { text: query, mode: 'find', maxNotes: 0, maxFiles });
    r = { ...r, files: f.files, state: { ...r.state, files: f.state.files }, query: { ...r.query, fileTerms: f.query.fileTerms } };
  }
  const bmIds = bm ? bm.hits.map((h) => h.note.id) : [];
  // The engine's own BM25 fallback (embedder off / no vectors) would just duplicate the BM25 list: fuse only real
  // embedding rankings.
  const embIds = !names && r.state.notes.ranker === 'embedding' ? r.notes.map((n) => n.id) : [];
  const fused = rrf([embIds, bmIds].filter((l) => l.length), maxNotes);

  let notes: KbSearchResult | null = null;
  if (bm) {
    const picked = fused.length
      ? await kbSearch(root, query, { notesIndex: o.notesIndex, pickIds: fused, maxResults: maxNotes, excludeIds: o.excludeIds })
      : { ...bm, hits: [] };
    // pickedHits scores by pick order (n..1); the results page drops hits under 25% of the top score, which would cut
    // the tail of a fused list that is already capped. Equal scores = render all, in fused order.
    for (const h of picked.hits) h.score = 1;
    // "+N more" counts only BM25 hits above the results floor that the page left out (every note has an embedding
    // score, so the fused pool's size says nothing about relevance).
    const top = bm.hits[0]?.score ?? 0, shown = new Set(fused);
    const more = bm.hits.filter((h) => h.score >= 0.25 * top && !shown.has(h.note.id)).length + (bm.omitted ?? 0);
    notes = { ...picked, warnings: bm.warnings, omitted: more, maxUsed: maxNotes };
  }

  const terms = new Set(r.query.fileTerms.map((t) => t.toLowerCase()));
  const files = r.files.map((f) => {
    const syms = index?.files.get(f.path)?.symbols ?? [];
    const defines = [...new Set(syms.map((s) => s.name).filter((n) => terms.has(n.toLowerCase())))].slice(0, 4);
    return { ...f, defines };
  });
  const result: AskResult = {
    query, notes, files,
    state: { notes: embIds.length ? (bmIds.length ? 'fused' : 'embedding') : bmIds.length ? 'bm25' : 'none', files: r.state.files, bm25: bmIds, embedding: embIds, fused },
    ms: Date.now() - t0,
  };
  // ask-log: what a transcript cannot show (which rankers ran and why, what was shown). Joined to transcripts by
  // ts + query offline; the CLI does not know the session id. Only when a notebook exists (never create .coldstart/).
  if (hasNb) logMetric(root, 'ask-log', {
    surface: o.surface ?? 'cli', query: query.slice(0, 300), shape: names ? 'names' : 'question',
    notesRanker: result.state.notes, notesReason: r.state.notes.reason, filesRanker: r.state.files.ranker, filesReason: r.state.files.reason,
    notes: (notes?.hits ?? []).map((h) => h.note.id), files: files.map((f) => f.path), ms: result.ms,
  });
  return result;
}

export function renderAskPage(a: AskResult): string {
  const parts: string[] = [];
  if (!a.notes) parts.push('No notebook in this repo yet: files only.', '');
  else if (a.notes.hits.length) parts.push(renderResultsPage(a.query, a.notes), '');
  else parts.push(`No notebook notes match "${a.query}".`, '');
  if (a.files.length) {
    const how = a.state.files.ranker === 'reranked' || a.state.files.reason === 'identifier-query' ? '' : `  (lexical only: ${a.state.files.reason === 'embedder-not-opted-in' ? 'embedder off, `coldstart init --embedder`' : 'no embedding re-rank'})`;
    parts.push(`# Code files for: ${a.query}${how}`, '');
    a.files.forEach((f, i) => parts.push(`${i + 1}. ${f.path}${f.defines.length ? `  defines: ${f.defines.join(', ')}` : ''}`));
    parts.push('', 'Next: `coldstart gs <file>` for a file\'s symbols and callers, or Read it.');
  } else if (!a.notes?.hits.length) {
    parts.push('No code files ranked either. Try `coldstart find` with the exact names you know.');
  }
  return parts.join('\n').trimEnd();
}
