/**
 * Prompt-time recall: what the UserPromptSubmit hooks of ALL three hosts inject (hooks/recall-run.mjs → hidden
 * `coldstart recall --stdin`). One call: the retrieval engine ranks notes AND files for the prompt, and the DECISION
 * MATRIX (`decide`) picks one of three actions for the prompt as a whole:
 *
 *   show   — orient moments: the first prompt of a session or after a compaction, or a NEW TOPIC mid-session.
 *            Up to 3 note pointers + files (files only with the embedder installed).
 *   hint   — a follow-up with new content and an unseen note the agent does not already have: ONE line naming the
 *            notes' titles and pointing at `coldstart kb search`. The agent decides; its question is sharper than
 *            the user's follow-up. Hinted notes are NOT marked seen (a later topic change can still show them),
 *            but are never hinted twice in a compaction window.
 *   silent — a terse continuation ("yes", "go ahead": the prompt alone has < 2 key terms), or nothing new to hint.
 *
 * Why not show notes on follow-ups (2026-11-29, USER-agreed): the learned gate barely beat never-injecting on three
 * held-out sets (v2 212 vs 192, v1 43 vs 44, v3 145 vs 135) and ~72% of real prompts need no injection; the need
 * shows up MID-TASK, where the PostToolUse nudges point at kb search / find / kb lookup. No similarity thresholds
 * (every score-shaped gate in the recall ledger failed); scores only order. Only real usage settles the rest, so
 * every decision is logged with its inputs to .metrics/recall-log.jsonl.
 *
 * The session-level inputs are HOST-NEUTRAL: the hook keeps them in the per-session seen state
 * (hooks/recall-seen.mjs `recall` field, cleared on compaction) — prompts since the last compaction and the last
 * prompts' key terms. Per-note facts (opened / written / anchor files touched) come from the host's transcript
 * (hooks/session-facts.mjs parseHostTranscript: Claude, Codex, Cursor); null only when the hook passed no transcript
 * path, and then every unseen note is hint-eligible.
 */
import { phrasesFor, readSurface, type Surface } from '../../hooks/surface.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { CodebaseIndex } from '../types.js';
import { isVendorOrMinified } from '../indexer/vendor.js';
import { retrieve, prevExchange, rankingOf, type RetrieveResult, type IndexArg } from './index.js';
import { buildRichPage } from '../server/find.js';
import { kbSearch, renderCompactPage } from '../kb/search.js';
import { notebookExists, logMetric } from '../kb/store.js';
import { loadKbNotesIndex } from '../kb/notes-index.js';
import { embedderDisabled } from '../../hooks/embed-client.mjs';
import { reducePrompt } from '../../hooks/prompt-terms.mjs';
import { parseHostTranscript, readTranscriptFile, cleanPrompt, notHuman, sessionFacts, type TranscriptEvent, type Turn } from '../../hooks/session-facts.mjs';

export type RecallHost = 'claude' | 'codex' | 'cursor';

/** The matrix's per-session memory, kept by the hook in the seen state and handed back each prompt. */
export interface RecallMemory {
  /** prompts recall has seen since the session started or the last compaction */
  prompts: number;
  /** key terms of the last HISTORY prompts (newest last) */
  history: string[][];
  /** note ids hinted since the last compaction */
  hinted: string[];
}

export interface RecallRequest {
  prompt: string;
  host: RecallHost;
  session?: string;
  /** The host's transcript (Claude JSONL, Codex rollout, Cursor agent transcript): per-note facts and the previous
   *  exchange are read from it. Absent → facts null, no previous exchange. */
  transcriptPath?: string;
  /** ms epoch of this session's last compaction, from the seen state (recall-compact.mjs → resetSeen). Added as a
   *  compact event: Cursor's transcript records none (summarise rewrites the file in place), and on the other hosts
   *  it duplicates the transcript's own marker harmlessly. */
  compactedAt?: number;
  /** note ids this session was already shown or wrote (hooks/recall-seen.mjs) */
  seen?: string[];
  memory?: RecallMemory;
  maxNotes?: number;
  maxFiles?: number;
}

export interface NoteFacts {
  shown: number; opened: number; written: number; since: number; justComp: number; files: number;
}

export interface RecallCandidate {
  id: string; title: string; type: string; rank: number; score: number; raw?: number; source: 'embedding' | 'bm25';
  /** null when the hook passed no transcript path */
  facts: NoteFacts | null;
}

/** Session-level inputs of the matrix (host-neutral). */
export interface PromptContext {
  /** prompts since session start / last compaction (0 = this is the orient prompt) */
  prompts: number;
  /** the prompt ALONE reduces to < 2 key terms ("yes", "go ahead", "pls proceed") */
  terse: boolean;
  /** share of this prompt's key terms already used by the last HISTORY prompts (null: no history / too few terms) */
  overlap: number | null;
  hinted: string[];
}

export type RecallAction = 'show' | 'hint' | 'silent';
export interface RecallDecision { action: RecallAction; ids: string[]; rule: string }

export interface RecallResult {
  /** rendered pointer page for the notes shown ('' = none) */
  notesPage: string;
  noteIds: string[];
  /** one line for a 'hint' ('' otherwise) */
  hint: string;
  hintedIds: string[];
  filesBlock: string;
  files: string[];
  action: RecallAction;
  /** the memory the hook stores for the next prompt */
  memory: RecallMemory;
  log: Record<string, unknown>;
}

export const RECALL_MAX_NOTES = 3;
export const RECALL_MAX_FILES = 3;
export const HISTORY = 3;
/** Below this share of known key terms a follow-up counts as a NEW TOPIC. A first guess, not measured: the log
 *  carries `overlap` so it can be tuned on real sessions. */
export const NEW_TOPIC_OVERLAP = 0.25;
/** A prompt needs this many key terms before "new topic" is judged at all. */
export const NEW_TOPIC_MIN_TERMS = 3;
/** Safety ceiling for the compact find blocks (JMRI 25 prompts 2026-12-05: mean 2.7 KB, max 3.5 KB; never hit). */
const MAX_FILES_BLOCK = 6000;

const termsOf = (text: string): { terms: string[]; terse: boolean } => {
  const r = reducePrompt(text);
  return { terms: [...new Set(r.terms.map((t: string) => t.toLowerCase()))], terse: !!r.skip };
};

/** The session-level row of the matrix, from the prompt alone + the stored memory. Cheap: no notes, no index. */
export function promptContext(prompt: string, memory?: RecallMemory): PromptContext & { terms: string[] } {
  const m = memory ?? { prompts: 0, history: [], hinted: [] };
  const { terms, terse } = termsOf(cleanPrompt(prompt));
  const known = new Set(m.history.flat());
  const overlap = known.size && terms.length >= NEW_TOPIC_MIN_TERMS ? terms.filter((t) => known.has(t)).length / terms.length : null;
  return { prompts: m.prompts, terse, overlap: overlap === null ? null : +overlap.toFixed(3), hinted: m.hinted, terms };
}

/** Does this prompt carry files (so the index is worth loading)? Only a session's first prompt: on a follow-up the
 *  prompt is terse context for a conversation and find rarely holds the right file (v-prompt1 2026-12-04: new-topic
 *  follow-ups that needed help, gold file in find's 3 = 1/9; first prompts 16/20). */
export const orientMoment = (c: PromptContext): boolean => c.prompts === 0;

/** Already in the agent's context, so a hint would add nothing. */
function alreadyHas(c: RecallCandidate): boolean {
  const f = c.facts;
  if (!f) return false; // Codex / Cursor: unknown → eligible
  // a file note whose file the agent already read/edited adds little; a flow still adds the cross-file part
  return !!(f.opened || f.written || (f.files && c.type === 'file'));
}

/** THE DECISION MATRIX. Pure: (prompt row, ranked unseen candidates) → one action for this prompt. */
export function decide(c: PromptContext, candidates: RecallCandidate[]): RecallDecision {
  // A show never repeats what the agent already has (opened / wrote / read the file a file note is about): recall is
  // the one surface coldstart pushes unasked, so a note already in context is pure tax. Nothing left → silent.
  const show = (rule: string): RecallDecision => {
    const ids = candidates.filter((x) => !alreadyHas(x)).slice(0, RECALL_MAX_NOTES).map((x) => x.id);
    return ids.length ? { action: 'show', ids, rule } : { action: 'silent', ids: [], rule: `${rule}:nothing-new` };
  };
  if (c.prompts === 0) return show('orient');
  if (c.terse) return { action: 'silent', ids: [], rule: 'terse-follow-up' };
  if (c.overlap !== null && c.overlap < NEW_TOPIC_OVERLAP) return show('new-topic');
  // same-topic follow-up: silent. The one-line hint it used to get was never needed (v-prompt1 2026-12-04, real
  // session facts: 0 of 13 hinted follow-ups needed help; new-topic shows: 9 of 14).
  return { action: 'silent', ids: [], rule: 'follow-up:same-topic' };
}

/** `surface`: how this repo's agent reaches coldstart (`init` records it, hooks/surface.mjs) — CLI command or MCP tool. */
export function renderHint(titles: string[], surface: Surface = 'cli'): string {
  return `The repo's notebook has notes that may bear on this: ${titles.map((t) => `"${t.slice(0, 90)}"`).join('; ')}. ` +
    `If you need them, ask: ${phrasesFor(surface).kbSearch('<what you want to know, in one sentence>')} — it returns the notes ` +
    `AND the code files ranked for your question.`;
}

const tick = (s: string) => `\`${s}\``;

/** The first-prompt VETO: the one note hook-mode BM25 ranks #1 for the full prompt. A ranked note is shown only when
 *  it is that note: two independent rankers agreeing is the strongest wrong-note filter measured (v-recall1 real:
 *  wrong notes 202 → 6; v-prompt1: notes on need-none prompts 105 → 9). Its cost, right notes BM25 misses, is mostly
 *  paid back by appendAnchors (their files still ride). null = BM25 has no note for these words. */
export async function bm25Top(root: string, prompt: string): Promise<string | null> {
  const r = await kbSearch(root, prompt, { strongOnly: true, noMarginGate: true, noMissLog: true, maxResults: 1 });
  return r.hits[0]?.note.id ?? null;
}

/** find's files untouched, then the first eligible anchor (indexed, non-test, non-vendor, non-.md, not already listed)
 *  of EACH ranked note in rank order, shown or not: the note text can be gated while its file still rides along. */
export function appendAnchors(r: RetrieveResult, index: CodebaseIndex): RetrieveResult {
  const seen = new Set(r.files.map((f) => f.path)), extra: RetrieveResult['files'] = [];
  for (const n of r.notes) {
    const p = n.anchors.find((a) => {
      const f = index.files.get(a);
      return !!f && !seen.has(a) && !f.isTestFile && !isVendorOrMinified(a, f) && !/\.md$/i.test(a);
    });
    if (p) { seen.add(p); extra.push({ path: p, lexRank: 0, lexScore: 0 }); } // lexRank 0 = came from a note, not find
  }
  return extra.length ? { ...r, files: [...r.files, ...extra] } : r;
}

/** Files as find's own top-file blocks (▸ [covered/total], Role, Read, Wired, Summary or preview), so the agent sees
 *  WHY each file is listed without re-running find. `ranked` = the retrieve result that ranked them (its ranking is
 *  reused, no second scan); a file that query never matched (a note's anchor) gets a bare line saying so. */
async function filesBlock(r: RetrieveResult, ranked: RetrieveResult, index: CodebaseIndex, root: string): Promise<string> {
  if (!r.files.length) return '';
  const fr = rankingOf.get(ranked);
  if (!fr) return filesBlockLines(r, index); // no ranking to reuse → the one-line list
  const paths = r.files.map((f) => f.path);
  const blocks = await buildRichPage(index, root, '', false, false, { ranking: fr, blocksFor: paths });
  const shown = new Set(blocks.split('\n').filter((l) => l.startsWith('▸ ')).map((l) => l.slice(2).split(/\s+/)[0]));
  const extra = paths.filter((p) => !shown.has(p)).map((p) => `▸ ${p}   (anchor of a related note; none of the prompt's terms appear in it)`);
  let block = `Files:\n\n` + [blocks, ...extra].filter(Boolean).join('\n\n');
  if (block.length > MAX_FILES_BLOCK) block = block.slice(0, MAX_FILES_BLOCK) + '…';
  return block;
}

function filesBlockLines(r: RetrieveResult, index: CodebaseIndex): string {
  if (!r.files.length) return '';
  const terms = new Set(r.query.fileTerms.map((t) => t.toLowerCase()));
  const lines = r.files.map((f) => {
    const defines = [...new Set((index.files.get(f.path)?.symbols ?? []).map((s) => s.name).filter((n) => terms.has(n.toLowerCase())))].slice(0, 4);
    const inPath = r.query.fileTerms.filter((t) => t.length > 2 && f.path.toLowerCase().includes(t.toLowerCase())).slice(0, 3);
    const why = [defines.length ? `defines ${defines.map(tick).join(', ')}` : '', inPath.length ? `named for ${inPath.map(tick).join(', ')}` : ''].filter(Boolean).join('; ');
    return `- ${f.path.slice(0, 200)}${why ? ` — ${why.slice(0, 200)}` : ''}`;
  });
  // the framing over notes + files is added by the hook (hooks/recall-run.mjs recallBlock), one statement for both
  let block = `Files:\n` + lines.join('\n');
  if (block.length > MAX_FILES_BLOCK) block = block.slice(0, MAX_FILES_BLOCK) + '…';
  return block;
}

/** Files can be shown for this prompt at all (embedder installed, not a slash command). */
export const wantsFiles = (prompt: string): boolean => !embedderDisabled() && !/^\/[\w:-]+(\s|$)/.test(cleanPrompt(prompt).trim());

export async function recall(root: string, indexArg: IndexArg, req: RecallRequest): Promise<RecallResult> {
  const t0 = Date.now();
  const mem = req.memory ?? { prompts: 0, history: [], hinted: [] };
  const empty = (why: string): RecallResult => ({
    notesPage: '', noteIds: [], hint: '', hintedIds: [], filesBlock: '', files: [], action: 'silent', memory: mem, log: { skip: why },
  });
  const text = cleanPrompt(req.prompt);
  if (notHuman(text)) return empty('not-human-prompt'); // hook text, not a user turn: the memory does not advance
  const hasNb = notebookExists(root);
  const pc = promptContext(text, mem);

  // The transcript gives the previous exchange and the per-note facts. This prompt may already be logged as the last
  // turn: drop it (a turn is strictly before this prompt).
  let tx: { events: TranscriptEvent[]; turns: Turn[] } | null = null;
  // Claude's hook always has a transcript (missing file = first prompt); Codex/Cursor only when the host sent a path
  if (req.transcriptPath || req.host === 'claude') {
    tx = { events: [], turns: [] }; // first prompt: the host may not have created the transcript file yet
    if (req.transcriptPath && existsSync(req.transcriptPath)) {
      try { tx = parseHostTranscript(req.host, readTranscriptFile(req.transcriptPath), root); } catch { /* facts stay empty */ }
      const last = tx.turns.at(-1);
      if (last && !last.reply && last.prompt.trim() === text.trim()) tx.turns.pop();
    }
    if (req.compactedAt && req.compactedAt > 0) {
      tx.events.push({ ts: new Date(req.compactedAt).toISOString(), kind: 'compact' });
      tx.events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    }
  }
  const lastC = tx?.events.filter((e) => e.kind === 'compact').at(-1)?.ts ?? '';
  const shownInTx = tx ? tx.events.filter((e) => e.kind === 'shown' && e.ts > lastC).map((e) => e.v!) : [];
  const seen = [...new Set([...(req.seen ?? []), ...shownInTx])];

  // A terse follow-up is silent whatever ranks: skip the engine (no embed, no index).
  const r = pc.prompts > 0 && pc.terse ? null : await retrieve(root, indexArg, {
    text, mode: 'prompt', prev: tx ? prevExchange(text, tx.turns) : undefined,
    shownNotes: seen, maxNotes: hasNb ? (req.maxNotes ?? RECALL_MAX_NOTES) : 0, maxFiles: req.maxFiles ?? RECALL_MAX_FILES,
    coldWaitMs: 2500, embedBudgetMs: 2500,
  });

  const index = await indexArg; // still loading when retrieve started (the recall CLI's first prompt)
  const nowTs = new Date().toISOString();
  const candidates: RecallCandidate[] = (r?.notes ?? []).map((n, i) => ({
    id: n.id, title: n.title, type: n.type, rank: i + 1, score: n.score, ...(n.raw !== undefined ? { raw: n.raw } : {}), source: n.source,
    facts: tx ? sessionFacts(tx, { id: n.id, file: n.id, anchors: n.anchors }, root, nowTs) : null,
  }));
  // First prompt: the BM25 veto (bm25Top). Follow-ups are not vetoed: there the new-topic rule is the yes/no, and the
  // veto cut its right shows 9 → 1 (v-prompt1 follow-ups with real session facts).
  const firstPrompt = pc.prompts === 0;
  const agreed = firstPrompt && r?.notes.length ? await bm25Top(root, text) : undefined;
  const d = decide(pc, agreed === undefined ? candidates : candidates.filter((c) => c.id === agreed));

  let notesPage = '', noteIds: string[] = [], hint = '', hintedIds: string[] = [];
  if (d.action === 'show' && d.ids.length) {
    const picked = await kbSearch(root, text, { notesIndex: loadKbNotesIndex(root), pickIds: d.ids, maxResults: d.ids.length, source: 'hook', strongOnly: true });
    if (picked.hits.length) { notesPage = renderCompactPage(text, picked); noteIds = picked.hits.map((h) => h.note.id); }
  } else if (d.action === 'hint') {
    const byId = new Map(candidates.map((x) => [x.id, x]));
    hintedIds = d.ids;
    hint = renderHint(d.ids.map((id) => byId.get(id)!.title), readSurface(root));
  }
  // files ride on EVERY first prompt (even when no note survives: young notebooks, no notebook) and never on a
  // follow-up (see orientMoment). Each ranked note's first anchor is APPENDED after find's files, whether or not the
  // veto let the note through (v-recall1 2026-12-03: gold file shown, find 3 → +anchors: real 14→27/40, onboard
  // 11→17/20, arches 11→14/14; never displaces find, unlike inserting after #1).
  const rf = r && index && firstPrompt ? appendAnchors(r, index) : r;
  const fb = firstPrompt && index && rf && r ? await filesBlock(rf, r, index, root) : '';
  const files = fb && rf ? rf.files.map((f) => f.path) : [];

  const memory: RecallMemory = {
    prompts: mem.prompts + 1,
    history: pc.terse ? mem.history : [...mem.history, pc.terms.slice(0, 40)].slice(-HISTORY),
    hinted: [...new Set([...mem.hinted, ...hintedIds])].slice(-100),
  };

  const log = {
    host: req.host, session: req.session ?? '', prompt: text.slice(0, 200),
    action: d.action, rule: d.rule, prompts: pc.prompts, terse: pc.terse, overlap: pc.overlap, seen: seen.length,
    // transcript-derived session context, for checking the host-neutral counter against the transcript
    ...(tx ? { firstPrompt: tx.turns.length === 0, justCompacted: !!lastC && lastC > (tx.turns.at(-1)?.ts ?? '') } : {}),
    notesRanker: r?.state.notes.ranker ?? 'skipped', notesReason: r?.state.notes.reason, withVec: r?.state.notes.withVec, staleVec: r?.state.notes.staleVec, active: r?.state.notes.active,
    candidates: candidates.map(({ title: _t, ...c }) => ({ ...c, picked: d.ids.includes(c.id) })),
    shown: noteIds, hinted: hintedIds,
    filesRanker: r?.state.files.ranker ?? 'skipped',
    filesReason: d.action !== 'show' ? `action-${d.action}` : index ? r?.state.files.reason
      : !wantsFiles(req.prompt) ? (embedderDisabled() ? 'embedder-not-installed' : 'slash-command') : 'index-not-ready',
    files,
    ms: Date.now() - t0,
  };
  // only when a notebook exists: a log write must never create .coldstart/notebook/
  if (hasNb) logMetric(root, 'recall-log', log);
  return { notesPage, noteIds, hint, hintedIds, filesBlock: fb, files, action: d.action, memory, log };
}
