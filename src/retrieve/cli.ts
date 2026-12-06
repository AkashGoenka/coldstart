/**
 * `coldstart retrieve` — hidden, eval-facing entry to the retrieval engine (src/retrieve/index.ts). No user-facing
 * surface calls it yet; it exists so the engine can be measured before the hook / find / kb search switch to it.
 *
 *   coldstart retrieve <text...> [--mode prompt|find|search] [--transcript <jsonl>] [--seen id,id] [--seen-files a,b]
 *                      [--max-notes N] [--max-files N] [--tests] [--cold-wait-ms N] [--root DIR] [--cache-dir DIR] [--json]
 *   coldstart retrieve --stdin      one RetrieveRequest as JSON on stdin (eval harnesses: prev exchange, shown sets…)
 *
 * --transcript (prompt mode): the previous exchange and the notes already shown since the last compaction are read
 * off a Claude Code transcript, the way the recall gate reads them.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { CodebaseIndex } from '../types.js';
import { resolve } from 'node:path';
import { getCacheDir } from '../cache/disk-cache.js';
import { ensureKeeper } from '../keeper.js';
import { getIndex, type BuildFn } from '../cli.js';
import { parseTranscript, cleanPrompt } from '../../hooks/session-facts.mjs';
import { prestartRank } from '../server/native-rank.js';
import { prevExchange, promptFileQuery, retrieve, type RetrieveMode, type RetrieveRequest } from './index.js';
import { recall, wantsFiles, promptContext, orientMoment, type RecallRequest } from './recall.js';

const err = (m: string) => process.stderr.write(m + '\n');

export async function runRetrieve(argv: string[], buildIndex: BuildFn): Promise<number> {
  const pos: string[] = [];
  const f: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--tests' || a === '--stdin' || a === '--no-files') f[a.slice(2)] = true;
    else if (a.startsWith('--')) f[a.slice(2)] = argv[++i] ?? '';
    else pos.push(a);
  }
  const root = resolve(String(f.root ?? '.'));
  const list = (v: unknown) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
  const num = (v: unknown) => (typeof v === 'string' && Number.isFinite(Number(v)) ? Number(v) : undefined);

  let req: RetrieveRequest;
  if (f.stdin) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } else {
    const mode = String(f.mode ?? 'prompt') as RetrieveMode;
    if (!['prompt', 'find', 'search'].includes(mode)) { err(`retrieve: unknown --mode ${mode}`); return 1; }
    req = { text: pos.join(' ').trim(), mode, shownNotes: list(f.seen), shownFiles: list(f['seen-files']),
      maxNotes: num(f['max-notes']), maxFiles: num(f['max-files']), tests: f.tests === true, coldWaitMs: num(f['cold-wait-ms']) };
  }
  if (!req.text?.trim()) { err('usage: coldstart retrieve <text...> [--mode prompt|find|search] [--json]  |  --stdin'); return 1; }
  if (req.mode === 'prompt') req.text = cleanPrompt(req.text);

  if (typeof f.transcript === 'string' && existsSync(f.transcript)) {
    const tx = parseTranscript(readFileSync(f.transcript, 'utf8'), root);
    const last = tx.turns.at(-1);
    if (last && !last.reply && last.prompt.trim() === req.text.trim()) tx.turns.pop(); // this prompt, already logged
    req.prev ??= prevExchange(req.text, tx.turns);
    const lastC = tx.events.filter((e) => e.kind === 'compact').at(-1)?.ts ?? '';
    const shown = tx.events.filter((e) => e.kind === 'shown' && e.ts > lastC).map((e) => e.v!);
    req.shownNotes = [...new Set([...(req.shownNotes ?? []), ...shown])];
  }
  if (typeof f['cache-dir'] === 'string') req.cacheDir = getCacheDir(root, f['cache-dir']);

  let index = null;
  if (!f['no-files']) {
    await ensureKeeper(root);
    index = await getIndex(root, typeof f['cache-dir'] === 'string' ? f['cache-dir'] : undefined, buildIndex, 'find');
  }
  const r = await retrieve(root, index, req);
  if (f.json) { process.stdout.write(JSON.stringify(r, null, 2) + '\n'); return 0; }

  const out: string[] = [`notes  [${r.state.notes.ranker}${r.state.notes.reason ? ` · ${r.state.notes.reason}` : ''} · ${r.state.notes.withVec}/${r.state.notes.active} with vectors · ${r.ms.notes}ms]`];
  for (const n of r.notes) out.push(`  ${n.score.toFixed(3)}  ${n.title}  → ${n.path}`);
  out.push(`files  [${r.state.files.ranker}${r.state.files.reason ? ` · ${r.state.files.reason}` : ''}${r.state.files.pool ? ` · ${r.state.files.withVec}/${r.state.files.pool} with vectors` : ''} · ${r.ms.files}ms]`);
  for (const x of r.files) out.push(`  #${x.lexRank} lex  ${x.path}`);
  out.push(`query  ${r.query.notes.replace(/\n/g, ' ⏎ ').slice(0, 200)}`);
  if (r.query.fileTerms.length) out.push(`terms  ${r.query.fileTerms.join(' ')}`);
  process.stdout.write(out.join('\n') + '\n');
  return 0;
}

/**
 * `coldstart recall --stdin` — hidden, hook-facing: the UserPromptSubmit hooks of all three hosts send one
 * RecallRequest (+ root) as JSON and get {notesPage, noteIds, filesBlock, files} back (src/retrieve/recall.ts).
 * The code index is only loaded when files are wanted, and under a deadline: a slow load costs the files, never the
 * notes.
 */
export async function runRecallCli(buildIndex: BuildFn): Promise<number> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let req: RecallRequest & { root?: string };
  try { req = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { err('recall: bad JSON on stdin'); return 1; }
  if (!req?.prompt) { process.stdout.write('{}\n'); return 0; }
  const root = resolve(String(req.root ?? '.'));
  let index: Promise<CodebaseIndex | null> | null = null;
  // files ride only on a first prompt (orientMoment): a follow-up never pays for the index load. The load is NOT
  // awaited here: recall() gets the promise, so the notes' and files' daemon round trips overlap it.
  if (wantsFiles(req.prompt) && orientMoment(promptContext(req.prompt, req.memory))) {
    const load = (async () => {
      await ensureKeeper(root);
      // start the Rust ranker on the files query now, so it runs while the index loads (rankFiles picks it up)
      const q = promptFileQuery(cleanPrompt(req.prompt));
      if (q && !q.skip) prestartRank(root, getCacheDir(root), q.query);
      return getIndex(root, undefined, buildIndex, 'find');
    })().catch(() => null);
    index = Promise.race([load, new Promise<null>((res) => setTimeout(() => res(null), INDEX_DEADLINE_MS).unref?.())]);
  }
  const r = await recall(root, index, { ...req, host: req.host ?? 'claude' });
  process.stdout.write(JSON.stringify(r) + '\n');
  return 0;
}
const INDEX_DEADLINE_MS = 2500;
