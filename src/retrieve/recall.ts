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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodebaseIndex } from '../types.js';
import { isVendorOrMinified } from '../indexer/vendor.js';
import { retrieve, prevExchange, type RetrieveResult, type RetrievedNote } from './index.js';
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
export const HINT_MAX = 2;
export const HISTORY = 3;
/** Below this share of known key terms a follow-up counts as a NEW TOPIC. A first guess, not measured: the log
 *  carries `overlap` so it can be tuned on real sessions. */
export const NEW_TOPIC_OVERLAP = 0.25;
/** A prompt needs this many key terms before "new topic" is judged at all. */
export const NEW_TOPIC_MIN_TERMS = 3;
const MAX_FILES_BLOCK = 1500;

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

/** Would this prompt SHOW (so files are worth loading the index for)? */
export const orientMoment = (c: PromptContext): boolean =>
  c.prompts === 0 || (!c.terse && c.overlap !== null && c.overlap < NEW_TOPIC_OVERLAP);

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
  const hinted = new Set(c.hinted);
  const fresh = candidates.filter((x) => !hinted.has(x.id) && !alreadyHas(x)).slice(0, HINT_MAX);
  if (!fresh.length) return { action: 'silent', ids: [], rule: 'follow-up:nothing-new' };
  return { action: 'hint', ids: fresh.map((x) => x.id), rule: 'follow-up:hint' };
}

/** `surface`: how this repo's agent reaches coldstart (`init` records it, hooks/surface.mjs) — CLI command or MCP tool. */
export function renderHint(titles: string[], surface: Surface = 'cli'): string {
  return `The repo's notebook has notes that may bear on this: ${titles.map((t) => `"${t.slice(0, 90)}"`).join('; ')}. ` +
    `If you need them, ask: ${phrasesFor(surface).kbSearch('<what you want to know, in one sentence>')} — it returns the notes ` +
    `AND the code files ranked for your question.`;
}

const tick = (s: string) => `\`${s}\``;

/** Words of a text: identifiers split (camelCase, snake, path), lowercased, plural-folded. */
function wordSet(s: string): Set<string> {
  const fold = (w: string) => (w.length > 4 ? w.replace(/ies$/, 'y').replace(/(sses|shes|ches|xes)$/, (m) => m.slice(0, -2)).replace(/([^s])s$/, '$1') : w);
  return new Set(s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1).map(fold));
}

/** Ids of the notes whose rendered text shares at least one word with the prompt's find terms. Unreadable note → kept. */
export function sharesAWord(root: string, prompt: string, notes: RetrievedNote[]): Set<string> {
  const q = wordSet(reducePrompt(prompt).terms.join(' '));
  return new Set(notes.filter((n) => {
    let text: string;
    try { text = readFileSync(join(root, n.path), 'utf8'); } catch { return true; }
    const w = wordSet(text);
    for (const t of q) if (w.has(t)) return true;
    return false;
  }).map((n) => n.id));
}

/** The shown notes' anchor files placed right after find's #1 (deduped, indexed, non-test, non-vendor, non-.md). */
export function promoteAnchors(r: RetrieveResult, index: CodebaseIndex, noteIds: string[], max: number): RetrieveResult {
  const byId = new Map(r.notes.map((n) => [n.id, n]));
  const anchors = noteIds.flatMap((id) => byId.get(id)?.anchors ?? []).filter((p) => {
    const f = index.files.get(p);
    return !!f && !f.isTestFile && !isVendorOrMinified(p, f) && !/\.md$/i.test(p);
  });
  if (!anchors.length) return r;
  const seen = new Set<string>(), files: RetrieveResult['files'] = [];
  const push = (f: RetrieveResult['files'][number]) => { if (!seen.has(f.path) && files.length < max) { seen.add(f.path); files.push(f); } };
  r.files.slice(0, 1).forEach(push);
  for (const p of anchors) push({ path: p, lexRank: 0, lexScore: 0 }); // lexRank 0 = came from a note, not find
  r.files.slice(1).forEach(push);
  return { ...r, files };
}

function filesBlock(r: RetrieveResult, index: CodebaseIndex, surface: Surface): string {
  if (!r.files.length) return '';
  const terms = new Set(r.query.fileTerms.map((t) => t.toLowerCase()));
  const lines = r.files.map((f) => {
    const defines = [...new Set((index.files.get(f.path)?.symbols ?? []).map((s) => s.name).filter((n) => terms.has(n.toLowerCase())))].slice(0, 4);
    const inPath = r.query.fileTerms.filter((t) => t.length > 2 && f.path.toLowerCase().includes(t.toLowerCase())).slice(0, 3);
    const why = [defines.length ? `defines ${defines.map(tick).join(', ')}` : '', inPath.length ? `named for ${inPath.map(tick).join(', ')}` : ''].filter(Boolean).join('; ');
    return `- ${f.path.slice(0, 200)}${why ? ` — ${why.slice(0, 200)}` : ''}`;
  });
  let block =
    `Files that may be relevant to this request (coldstart ranked them for the prompt, by meaning — ` +
    `a starting point, not an answer; ignore them if the request isn't about code):\n` + lines.join('\n') +
    `\n${phrasesFor(surface).gs('<file>')} shows a file's shape and who uses it.`;
  if (block.length > MAX_FILES_BLOCK) block = block.slice(0, MAX_FILES_BLOCK) + '…';
  return block;
}

/** Files can be shown for this prompt at all (embedder installed, not a slash command). */
export const wantsFiles = (prompt: string): boolean => !embedderDisabled() && !/^\/[\w:-]+(\s|$)/.test(cleanPrompt(prompt).trim());

export async function recall(root: string, index: CodebaseIndex | null, req: RecallRequest): Promise<RecallResult> {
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
  const r = pc.prompts > 0 && pc.terse ? null : await retrieve(root, index, {
    text, mode: 'prompt', prev: tx ? prevExchange(text, tx.turns) : undefined,
    shownNotes: seen, maxNotes: hasNb ? (req.maxNotes ?? RECALL_MAX_NOTES) : 0, maxFiles: req.maxFiles ?? RECALL_MAX_FILES,
    coldWaitMs: 2500, embedBudgetMs: 2500,
  });

  const nowTs = new Date().toISOString();
  const candidates: RecallCandidate[] = (r?.notes ?? []).map((n, i) => ({
    id: n.id, title: n.title, type: n.type, rank: i + 1, score: n.score, ...(n.raw !== undefined ? { raw: n.raw } : {}), source: n.source,
    facts: tx ? sessionFacts(tx, { id: n.id, file: n.id, anchors: n.anchors }, root, nowTs) : null,
  }));
  // First prompt: drop a note that shares no word with the prompt's terms (v-recall1: removes ~10% of wrong notes,
  // lost 1 right note of 85). Files still ride on a first prompt when every note is dropped (see `fb` below).
  const firstPrompt = pc.prompts === 0;
  const kept = firstPrompt && r ? sharesAWord(root, text, r.notes) : null;
  const d = decide(pc, kept ? candidates.filter((c) => kept.has(c.id)) : candidates);

  let notesPage = '', noteIds: string[] = [], hint = '', hintedIds: string[] = [];
  if (d.action === 'show' && d.ids.length) {
    const picked = await kbSearch(root, text, { notesIndex: loadKbNotesIndex(root), pickIds: d.ids, maxResults: d.ids.length, source: 'hook', strongOnly: true });
    if (picked.hits.length) { notesPage = renderCompactPage(text, picked); noteIds = picked.hits.map((h) => h.note.id); }
  } else if (d.action === 'hint') {
    const byId = new Map(candidates.map((x) => [x.id, x]));
    hintedIds = d.ids;
    hint = renderHint(d.ids.map((id) => byId.get(id)!.title), readSurface(root));
  }
  // files ride on 'show' (orient / new topic) and on EVERY first prompt (even when no note survives: young notebooks,
  // no notebook); a follow-up's files are the agent's to ask for. On a first prompt the shown notes' anchor files go
  // right AFTER find's #1, never above it (v-recall1: above find broke find's right answer far more often when the
  // right file had no note yet).
  const rf = r && index && firstPrompt && noteIds.length ? promoteAnchors(r, index, noteIds, req.maxFiles ?? RECALL_MAX_FILES) : r;
  const fb = (d.action === 'show' || firstPrompt) && index && rf ? filesBlock(rf, index, readSurface(root)) : '';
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
