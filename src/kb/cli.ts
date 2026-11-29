/**
 * `coldstart kb <verb>` — the notebook's CLI surface. Same reader discipline
 * as find/gs: stdout carries only the answer, diagnostics go to stderr.
 *
 *   kb search <words...> [--max N] [--json] [--hook] [--no-index] [--seen a,b] [--ids a,b]
 *   kb lookup <path> [symbol] [--json]
 *   kb write <spec.json | ->  [--into ID] [--new] [--force] [--session S]
 *   kb status [--paths a,b,c] [--json]
 *   kb lint  [--json] [--no-index]
 *   kb render [--id ID]
 *   kb init
 *   kb migrate
 *
 * Exit codes: 0 ok · 1 bad input/error · 2 not found · 3 write returned
 * candidates (two-phase gate: re-run with --into <id> or --new).
 */
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { ensureKeeper } from '../keeper.js';
import { setupNotebook, wireClaudeKbHooks } from '../init.js';
import { kbSearch, renderSearchPage, renderResultsPage, renderCompactPage } from './search.js';
import { loadKbNotesIndex } from './notes-index.js';
import type { WriteSpec } from './write.js';
import { writeGuideCli } from './write-guide.js';
import { kbWriteBatch } from './write-batch.js';
import { kbLookup, renderLookup } from './lookup.js';
import { kbLint, lintSummary } from './lint.js';
import { kbCommit } from './commit.js';
import { stampAnchors, freshnessLine } from './freshness.js';
import { loadAll, renderIds, initSkeleton, notebookExists, notebookDir, logMetric } from './store.js';
import { KB_RAW_VERSION } from './raw-log.js';
import { kbView } from './view.js';
import { notifyEmbedder, repoCacheDir } from '../../hooks/embed-client.mjs';
import { VIEW_TEMPLATE } from './view-template.js';
import { kbAsk, renderAskPage } from './ask.js';
import { getIndex, type BuildFn } from '../cli.js';

function err(...args: unknown[]): void {
  process.stderr.write(args.join(' ') + '\n');
}
function out(s: string): void {
  process.stdout.write(s + '\n');
}

interface KbFlags {
  root: string;
  json: boolean;
  hook: boolean;
  noIndex: boolean;
  max?: number;
  into?: string;
  isNew: boolean;
  force: boolean;
  commit: boolean;
  id?: string;
  paths?: string[];
  session?: string;
  agent?: string;
  message?: string;
  noOpen: boolean;
  decision?: string;
  why?: string;
  /** --seen a,b,c — note ids already injected this session (hook dedup). */
  seen?: string[];
  /** --ids a,b,c — render exactly these notes, in order (the recall gate
   *  picked them; hooks/session-facts.mjs). Skips BM25 ranking + margin gate. */
  ids?: string[];
}

function parseKbArgs(argv: string[]): { positional: string[]; flags: KbFlags } {
  const positional: string[] = [];
  const flags: KbFlags = { root: '.', json: false, hook: false, noIndex: false, isNew: false, force: false, commit: false, noOpen: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--root': flags.root = argv[++i] ?? '.'; break;
      case '--json': flags.json = true; break;
      case '--hook': flags.hook = true; break;
      case '--no-index': flags.noIndex = true; break;
      case '--max': flags.max = Number(argv[++i]) || undefined; break;
      case '--seen': flags.seen = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--ids': flags.ids = (argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--into': flags.into = argv[++i]; break;
      case '--new': flags.isNew = true; break;
      case '--force': flags.force = true; break;
      case '--commit-notebook': flags.commit = true; break;
      case '--no-open': flags.noOpen = true; break;
      case '--id': flags.id = argv[++i]; break;
      case '--paths': flags.paths = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean); break;
      case '--session': flags.session = argv[++i]; break;
      case '--agent': flags.agent = argv[++i]; break;
      case '-m': case '--message': flags.message = argv[++i]; break;
      case '--decision': flags.decision = argv[++i]; break;
      case '--why': flags.why = argv[++i]; break;
      default:
        if (a.startsWith('--')) err(`[coldstart kb] unknown flag: ${a}`);
        else positional.push(a);
    }
  }
  flags.root = resolve(flags.root);
  return { positional, flags };
}

const USAGE = `usage: coldstart kb <verb>
  search <words...>   find notes (words, symbols, or file names — tried BEFORE find; --max N widens the default 8)
  lookup <path> [sym] everything known at an exact address (file card, facets, flows, lessons)
  write <spec.json|-> save/correct a note from a JSON spec (see coldstart.md)
  status [--paths ..] notebook overview, or per-path notes+freshness (--json for hooks)
  lint                mechanical worklist (dead anchors, duplicate flows, orphans)
  repair [--json]     worklist of notes that are written but unfindable (agent work; writes nothing)
  render [--id ID]    re-fold .raw → derived md
  view [--no-open]    generate a single-file HTML browser of the notebook and open it
  commit [-m "msg"]   deliberate publish: commit ONLY the notebook .raw to git
  init                create the notebook skeleton in this repo
  migrate             verify the .raw format version`;

export async function runKb(argv: string[], buildIndex?: BuildFn): Promise<number> {
  const verb = argv[0];
  const { positional, flags } = parseKbArgs(argv.slice(1));
  const root = flags.root;

  switch (verb) {
    case 'search': return cmdSearch(positional, flags, buildIndex);
    case 'lookup': return cmdLookup(positional, flags);
    case 'write': {
      const rc = await cmdWrite(positional, flags);
      // notes changed → the embedder daemon re-diffs this repo's note vectors. optIn: false — note vectors need no
      // opt-in (the recall hook ranks by them on every prompt); with the default the ping was dropped on every
      // machine without `init --embedder`, so a written note waited for the next prompt to be noticed (2026-11-29:
      // 5 notes written 12:12 UTC, first reconcile 16:37). Only an explicit off (COLDSTART_EMBEDDER=0) skips it.
      if (positional[0]) await pingNotesChanged(root);
      return rc;
    }
    case 'status': return cmdStatus(flags);
    case 'flow-decision': return cmdFlowDecision(flags);
    case 'lint': return cmdLint(flags);
    // Detection runs INSIDE the command: a clean notebook prints one line and
    // fires no agent prompt. planRepairs itself loads no index — the notebook
    // is the only input, so detection works in a repo whose keeper has never
    // started. mechanicalSymbolRepair (run first, so its fixes are reflected in
    // the report below) DOES write, but only the one derivable field — see
    // repair.ts's header for why that's not the same as fixing everything.
    case 'repair': {
      if (!requireNotebook(root)) return 2;
      const { planRepairs, repairWorklist, mechanicalSymbolRepair } = await import('./repair.js');
      const mechanical = await mechanicalSymbolRepair(root);
      const report = planRepairs(root);
      if (flags.json) {
        out(JSON.stringify({ ...report, mechanicallyFixed: mechanical.fixed }, null, 2));
      } else {
        const lines: string[] = [];
        if (mechanical.fixed.length) {
          lines.push(
            `kb repair: mechanically backfilled anchor symbols (from the code index — no judgement `
            + `needed) on ${mechanical.fixed.length} note${mechanical.fixed.length === 1 ? '' : 's'}:`,
          );
          for (const f of mechanical.fixed) lines.push(`  - ${f.note} (${f.path}): ${f.symbols.join(', ')}`);
          lines.push('');
        }
        lines.push(repairWorklist(report));
        out(lines.join('\n'));
      }
      return 0;
    }
    case 'render': {
      if (!requireNotebook(root)) return 2;
      const ids = renderIds(root, flags.id ? [flags.id] : undefined);
      if (ids.length) await pingNotesChanged(root); // a re-render can change the note text the vector is keyed on
      out(`kb render: ${ids.length} note${ids.length === 1 ? '' : 's'} rendered`);
      return 0;
    }
    case 'view': {
      if (!requireNotebook(root)) return 2;
      const generated = new Date().toISOString().slice(0, 10);
      const p = kbView(root, VIEW_TEMPLATE, { open: !flags.noOpen, generated });
      out(`kb view: wrote ${p}${flags.noOpen ? '' : ' — opening in browser'}`);
      return 0;
    }
    case 'commit': {
      if (!requireNotebook(root)) return 2;
      const res = kbCommit(root, flags.message);
      if (res.kind === 'error') { err(res.message); return 1; }
      out(res.message);
      return 0;
    }
    case 'init': return cmdInit(root, flags.commit);
    case 'migrate': {
      if (!requireNotebook(root)) return 2;
      out(`kb migrate: format v${KB_RAW_VERSION} — nothing to migrate.`);
      return 0;
    }
    default:
      err(USAGE);
      return 1;
  }
}

/** Note text changed → tell the embedder daemon (spawning it if absent). Never throws, never needs the opt-in. */
export async function pingNotesChanged(root: string): Promise<void> {
  await notifyEmbedder('notes-changed', root, repoCacheDir(root), {}, { optIn: false }).catch(() => {});
}

function requireNotebook(root: string): boolean {
  if (notebookExists(root)) return true;
  err(`[coldstart kb] no notebook at ${notebookDir(root)} — run \`coldstart kb init\` first`);
  return false;
}

async function cmdSearch(words: string[], flags: KbFlags, buildIndex?: BuildFn): Promise<number> {
  const query = words.join(' ').trim();
  if (!query) { err('usage: coldstart kb search "<question>" — what you want to know, in plain words, plus the names you know'); return 1; }

  // Agent-facing search (not the hook, not the gate's --ids): notes AND code files for a question (src/kb/ask.ts).
  // This is the one kb reader that loads the code index: files can't be ranked without it. It READS the keeper's
  // cache like find does (readers never build); --no-index keeps the old notes-only page.
  if (!flags.hook && !flags.ids?.length && !flags.noIndex && buildIndex) {
    await ensureKeeper(flags.root);
    const notesIndex = notebookExists(flags.root) ? loadKbNotesIndex(flags.root) : null;
    const index = await getIndex(flags.root, undefined, buildIndex, 'find');
    const a = await kbAsk(flags.root, index, query, {
      notesIndex, maxNotes: flags.max, excludeIds: flags.seen?.length ? new Set(flags.seen) : undefined,
    });
    for (const w of a.notes?.warnings ?? []) err(`[coldstart kb] ${w}`);
    if (flags.json) {
      out(JSON.stringify({
        query, ms: a.ms, state: a.state,
        notes: (a.notes?.hits ?? []).map((h) => ({ id: h.note.id, type: h.note.type, title: h.note.title, path: `.coldstart/notebook/notes/${h.note.id}.md`, anchors: h.stamped })),
        files: a.files,
      }, null, 2));
    } else out(renderAskPage(a));
    return 0;
  }

  if (!notebookExists(flags.root)) {
    // Empty KB → no tax: tell the agent to go straight to find.
    out(`No notebook in this repo yet. Use \`coldstart find\` as usual.`);
    return 0;
  }

  // The keeper maintains the notes index (lane 2, absence stamps, rename
  // overlay); the reader only picks it up from disk — the code index is NEVER
  // loaded here (C1). Hook mode skips the keeper spawn (latency budget) but
  // still reads the sidecar for absence verdicts and renamed anchors.
  let notesIndex = null;
  if (!flags.noIndex) {
    if (!flags.hook) await ensureKeeper(flags.root);
    notesIndex = loadKbNotesIndex(flags.root);
  }

  const result = await kbSearch(flags.root, query, {
    notesIndex,
    // Tool mode is a search engine (wide page, previews + openable paths, one
    // Read for depth); hook mode stays narrow — injected context is re-read
    // every turn, so its page must stay small.
    maxResults: flags.max ?? (flags.hook ? 3 : 8),
    source: flags.hook ? 'hook' : 'tool',
    strongOnly: flags.hook, // an arbitrary user sentence must not inject weak grazes
    excludeIds: flags.seen?.length ? new Set(flags.seen) : undefined,
    pickIds: flags.ids?.length ? flags.ids : undefined,
  });
  for (const w of result.warnings) err(`[coldstart kb] ${w}`);

  // Every injection decision grows the calibration corpus (the hook margin is
  // re-derived from real runs, never hand-maintained).
  if (flags.hook && result.hits.length) {
    logMetric(flags.root, 'inject-log', {
      query: query.slice(0, 200),
      ...(flags.ids?.length ? { picked: 'gate' } : {}),
      top: result.hits[0].note.id,
      // Which query tokens matched the top note — not recoverable
      // from the query string after the fact, and the input any later analysis
      // of injection quality needs.
      carriers: result.hits[0].carriers,
      scores: result.hits.map((h) => Math.round(h.score * 100) / 100),
    });
  }

  if (flags.json) {
    out(JSON.stringify({
      query,
      terms: result.terms,
      omitted: result.omitted ?? 0,
      maxUsed: result.maxUsed,
      hits: result.hits.map((h) => ({
        id: h.note.id, type: h.note.type, kind: h.note.kind, title: h.note.title,
        // Evidence state, derived from the live stamps — NOT from h.tier, which
        // stopped encoding staleness in 2026-07-30 (freshness labels, it does
        // not rank). The emitted vocabulary is unchanged for consumers.
        status: h.note.status, tier: h.inactive ? 'inactive' : h.note.status !== 'active' ? 'superseded' : h.stamped.some((s) => s.state === 'changed' || s.state === 'missing') ? 'stale' : h.stamped.some((s) => s.state === 'moved') ? 'moved' : 'fresh',
        updated: h.note.updated, score: Math.round(h.score * 100) / 100,
        anchors: h.stamped, absence: h.absence,
        page: renderSearchPage(flags.root, query, { ...result, hits: [h] }),
      })),
    }, null, 2));
  } else if (flags.hook) {
    // Tiered injection: full body for a gate-passing top hit (kills the
    // fetch turn), titles + gists for the rest.
    out(renderCompactPage(query, result));
  } else {
    out(renderResultsPage(query, result));
  }
  return 0;
}

function cmdLookup(positional: string[], flags: KbFlags): number {
  const [path, symbol] = positional;
  if (!path) { err('usage: coldstart kb lookup <path> [symbol] — exact repo-relative path, optional top-level symbol'); return 1; }
  if (!requireNotebook(flags.root)) return 2;
  const result = kbLookup(flags.root, path, symbol);
  for (const w of result.warnings) err(`[coldstart kb] ${w}`);
  if (flags.json) { out(JSON.stringify(result, null, 2)); }
  else out(renderLookup(result));
  return result.fileNote || result.flows.length || result.lessons.length ? 0 : 2;
}

/** Read all of stdin. readFileSync(0) throws EAGAIN whenever stdin is a pipe
 *  that is momentarily empty (always for specs > the 64KB pipe buffer, and
 *  timing-dependent at any size when the writer is slow) — the stream API
 *  waits instead. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function cmdWrite(positional: string[], flags: KbFlags): Promise<number> {
  const src = positional[0];
  if (!src) { out(writeGuideCli()); return 0; }
  let raw = '';
  try {
    raw = src === '-' ? await readStdin() : readFileSync(src, 'utf8');
  } catch (e) {
    err(`[coldstart kb] cannot read spec: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    err(`[coldstart kb] spec is not valid JSON: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  // A JSON array = a batch (the capture path — all notes in one call). A single
  // object stays a batch of one, so the output/exit below is byte-compatible
  // with the pre-batch behavior.
  const isBatch = Array.isArray(parsed);
  const specs = (isBatch ? parsed : [parsed]) as WriteSpec[];
  if (!specs.length) { err('[coldstart kb] spec array is empty — nothing to write'); return 1; }

  initSkeleton(flags.root); // first write creates the notebook
  const batch = await kbWriteBatch(flags.root, specs, {
    into: flags.into, isNew: flags.isNew, force: flags.force, session: flags.session, agent: flags.agent,
  });

  // Flow decision, folded into the write so capture costs ONE call instead of
  // two. The standalone `kb flow-decision` stays for the case this cannot
  // cover — deciding no note was warranted, where there is no write to ride on.
  if (flags.decision) recordFlowDecision(flags);

  if (!isBatch) {
    const o = batch.outcomes[0];
    if (o.status === 'error') { err(`[coldstart kb] ${o.message}`); return 1; }
    if (o.status === 'candidates') {
      out([
        'kb write: possible existing notes for this concept —',
        ...(o.candidates ?? []).map((c) => `  --into ${c.id}   [${c.type}] ${c.title}${c.summary ? ` — ${c.summary}` : ''}`),
        '',
        o.message ?? '',
      ].join('\n'));
      return 3;
    }
    // Warnings ride on STDOUT — the writing agent must see and fix them now (a
    // typo'd path is a silently dangling link forever after).
    const warned = o.warnings?.length ? '\n' + o.warnings.map((w) => `warning: ${w}`).join('\n') : '';
    out(`kb write: ${o.op} → ${o.id}${warned}${batch.coverage ? `\n${batch.coverage}` : ''}`);
    return 0;
  }

  // Batch: one block per note, then the aggregated coverage line. Errors are
  // reported alongside successes — a malformed note never hides the good ones.
  const lines: string[] = [
    `kb write: ${batch.written} written · ${batch.errors} error(s) · ${batch.candidates} need a reuse decision`,
  ];
  for (const o of batch.outcomes) {
    if (o.status === 'written') {
      lines.push(`  ✓ ${o.op} → ${o.id}  (${o.label})`);
      for (const w of o.warnings ?? []) lines.push(`      warning: ${w}`);
    } else if (o.status === 'candidates') {
      lines.push(`  ? ${o.label} — possible existing notes:`);
      for (const c of o.candidates ?? []) lines.push(`      --into ${c.id}   [${c.type}] ${c.title}`);
      if (o.message) lines.push(`      ${o.message}`);
    } else {
      lines.push(`  ✗ ${o.label} — ${o.message}`);
    }
  }
  if (batch.coverage) { lines.push(''); lines.push(batch.coverage); }
  out(lines.join('\n'));

  if (batch.written) return 0;
  if (batch.errors) return 1;
  return 3; // only reuse-gate candidates, nothing written or errored
}

/** Record the capture's flow decision — the one capture outcome writes cannot show.
 *  `capture.jsonl` already logs every note WRITTEN with its type, so "a flow was
 *  created/updated" is observable; "a flow was considered and declined" is not, and
 *  neither is "the knowledge was folded into an existing flow instead of a new one".
 *  Without those two, a flow-rate change is uninterpretable — we cannot tell a prompt
 *  that suppresses flows from one agents never reach. Diagnostic instrument: remove it
 *  once the flow gate is tuned. Best-effort, never fails a capture. */
function recordFlowDecision(flags: KbFlags): void {
  if (!flags.decision || !['none', 'new', 'update'].includes(flags.decision)) return;
  logMetric(flags.root, 'capture', {
    event: 'flow-decision',
    decision: flags.decision,
    id: flags.id,
    why: flags.why,
    session: flags.session,
  });
}

function cmdFlowDecision(flags: KbFlags): number {
  const decision = flags.decision;
  if (!decision || !['none', 'new', 'update'].includes(decision)) {
    out('usage: kb flow-decision --decision none|new|update [--id <flow id>] [--why "<one clause>"]');
    return 2;
  }
  recordFlowDecision(flags);
  return 0;
}

function cmdStatus(flags: KbFlags): number {
  if (!requireNotebook(flags.root)) return flags.json ? (out('{"notes":[],"paths":[]}'), 0) : 2;
  const { notes, warnings } = loadAll(flags.root);

  if (flags.paths?.length) {
    const perPath = flags.paths.map((p) => {
      const anchored = notes
        .filter((n) => n.anchors.some((a) => a.path === p))
        .map((n) => {
          const stamped = stampAnchors(flags.root, n.anchors.filter((a) => a.path === p));
          return {
            id: n.id, type: n.type, title: n.title, status: n.status,
            state: stamped[0]?.state ?? 'unverified',
          };
        });
      return { path: p, notes: anchored };
    });
    if (flags.json) out(JSON.stringify({ paths: perPath }, null, 2));
    else {
      for (const { path, notes: anchored } of perPath) {
        out(`${path}: ${anchored.length ? anchored.map((n) => `${n.id} [${n.type} · ${n.state}]`).join(', ') : '(no notes)'}`);
      }
    }
    return 0;
  }

  const byType = { file: 0, flow: 0, lesson: 0 };
  let flagged = 0, superseded = 0;
  for (const n of notes) {
    byType[n.type]++;
    if (n.status !== 'active') superseded++;
    else if (stampAnchors(flags.root, n.anchors).some((s) => s.state === 'changed' || s.state === 'missing')) flagged++;
  }
  if (flags.json) {
    out(JSON.stringify({ total: notes.length, byType, flagged, superseded, warnings: warnings.length }, null, 2));
  } else {
    out(`notebook: ${notes.length} notes (${byType.file} file · ${byType.flow} flow · ${byType.lesson} lesson) · ${flagged} flagged stale · ${superseded} superseded/retracted${warnings.length ? ` · ${warnings.length} raw warnings (run kb lint)` : ''}`);
  }
  return 0;
}

async function cmdLint(flags: KbFlags): Promise<number> {
  if (!requireNotebook(flags.root)) return 2;
  const notesIndex = flags.noIndex ? null : loadKbNotesIndex(flags.root);
  const findings = await kbLint(flags.root, notesIndex);
  if (flags.json) out(JSON.stringify({ findings }, null, 2));
  else out(lintSummary(findings));
  return 0;
}

// ---------------------------------------------------------------------------
// kb init — a thin alias over `coldstart init`'s shared notebook setup. Kept
// for muscle memory: sets up the notebook files + git wiring + Claude hooks,
// but NOT coldstart.md or the find/gs hooks (that's the full `coldstart init`).
// ---------------------------------------------------------------------------

function cmdInit(root: string, commit: boolean): number {
  setupNotebook(root, commit); // skeleton + .gitattributes + gitignore (prints status to stderr)
  const kb = wireClaudeKbHooks(root);
  const kbLine = typeof kb === 'string'
    ? `- .claude/settings.json ${kb}: recall on UserPromptSubmit + capture on Stop/SubagentStop`
    : `- HOOKS NOT WIRED: ${kb.error}`;
  out(`kb init: notebook ready at ${notebookDir(root)}
${kbLine}
- for the full setup (coldstart.md + find/gs hooks), run \`coldstart init\`
- try it: \`coldstart kb search <words>\` · \`coldstart kb write <spec.json>\` · \`coldstart kb status\``);
  return 0;
}
