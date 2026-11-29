/**
 * coldstart embed status | stop — the embedder daemon (docs/embedder-daemon-design.md §6).
 * status: daemon pid / memory / model / idle exit + per-repo % done. Falls back to the last state.json the
 * daemon wrote when it isn't running. stop: a socket message (Windows has no graceful SIGTERM).
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { findRepoRoot } from '../hooks/elicit-core.mjs';
import { request, embedderDisabled } from '../hooks/embed-client.mjs';
import { embedderHome } from '../hooks/embed-recipe.mjs';

const mb = (b: number) => `${(b / 1048576).toFixed(0)} MB`;
const ago = (t: number) => { const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`; };

/** Daemon status words → what they mean to a reader. */
const STATUS_WORDS: Record<string, string> = {
  'no-sketches': 'nothing to embed yet (no notes or code sketches found)',
};

export interface StatusView {
  /** where the command runs: its repo is listed first and marked as the current project */
  cwd?: string;
  /** a repo whose directory is gone is hidden (and counted), never shown as done */
  exists?: (dir: string) => boolean;
  /** the current project's repo root when it is a coldstart repo the daemon has no entry for */
  currentRoot?: string;
  bold?: boolean;
}

/** The repo root the daemon tracks that contains `cwd` (deepest wins), or ''. Both sides are resolved before
 *  comparing: resolving only `cwd` turned '/w/app' into 'D:\w\app' on Windows, so no root ever matched. The
 *  ORIGINAL root string is returned, because the caller compares it against the daemon's own keys. */
export function currentRepo(roots: string[], cwd: string): string {
  const c = resolve(cwd);
  const inside = (r: string): boolean => {
    const rr = resolve(r);
    return c === rr || c.startsWith(rr.endsWith(sep) ? rr : rr + sep);
  };
  return roots.filter(inside).sort((a, b) => b.length - a.length)[0] ?? '';
}

/**
 * One daemon serves every repo on the machine (like `docker ps`, the list is the machine's), so all repos are listed;
 * the one the command runs in comes first, marked "(current project)" — and when the daemon has no entry for it, a
 * line says so, so "why are the others embedded and not mine" has an answer on screen.
 */
export function formatStatus(st: any, live: boolean, view: StatusView = {}): string {
  const lines: string[] = [];
  if (live) {
    const m = st.model ?? {};
    const model = m.status === 'downloading' && m.total ? `downloading ${mb(m.have ?? 0)} / ${mb(m.total)}` : m.status;
    const idle = st.idleExitAt ? (st.idleExitAt > Date.now() ? `idle exit in ${ago(2 * Date.now() - st.idleExitAt)}` : 'idle exit due') : '';
    lines.push(`embedder: running · pid ${st.pid} · ${st.rssMB} MB · model ${model}${st.selfBenchMs != null ? ` · query ${st.selfBenchMs} ms` : ''} · ${st.threads} thread(s)${st.lane ? ` · query lane ${st.lane.state} ${st.lane.rssMB} MB` : ''}${idle ? ` · ${idle}` : ''}`);
  } else {
    lines.push(`embedder: not running${st ? ` (last seen ${ago(st.lastActivityAt ?? st.startedAt)} ago)` : ''} — starts on the next index save or prompt`);
  }
  const exists = view.exists ?? (() => true);
  const all = Object.entries<any>(st?.repos ?? {});
  const kept = all.filter(([root]) => exists(root));
  const cur = view.cwd ? currentRepo(kept.map(([r]) => r), view.cwd) : '';
  const mark = (s: string) => (view.bold ? `\x1b[1m${s}\x1b[22m` : s);
  const ordered = cur ? [...kept.filter(([r]) => r === cur), ...kept.filter(([r]) => r !== cur)] : kept;
  if (!cur && view.currentRoot) {
    lines.push(mark(`  ${view.currentRoot}  not embedded yet  (current project)`) + ' — starts on the next index save or prompt here');
  }
  for (const [root, r] of ordered) {
    const pct = r.total ? Math.floor((100 * r.done) / r.total) : 0;
    const what = STATUS_WORDS[r.status] ?? `${r.status}  ${r.done}/${r.total} (${pct}%)`;
    const line = `  ${root}  ${what}${r.queued ? ` · ${r.queued} queued` : ''}`;
    lines.push(root === cur ? mark(`${line}  (current project)`) : line);
  }
  const gone = all.length - kept.length;
  if (gone) lines.push(`  (${gone} repo(s) no longer on disk, not shown)`);
  if (st?.failures) lines.push(`  ${st.failures} embed failure(s) — see ${join(embedderHome(), 'embedder.log')}`);
  return lines.join('\n');
}

export async function runEmbed(args: string[]): Promise<number> {
  const sub = args[0] ?? 'status';
  if (embedderDisabled()) { process.stdout.write('embedder: not installed — turn it on with `coldstart init --embedder`\n'); return 0; }
  if (sub === 'status') {
    const live = await request({ op: 'status' }, { connectMs: 300, budgetMs: 1000 });
    let st = live;
    if (!st) { try { st = JSON.parse(readFileSync(join(embedderHome(), 'state.json'), 'utf8')); } catch { st = null; } }
    const cwd = process.cwd();
    process.stdout.write(formatStatus(st, !!live, {
      cwd, exists: existsSync, currentRoot: findRepoRoot(cwd) || undefined, bold: !!process.stdout.isTTY && !process.env.NO_COLOR,
    }) + '\n');
    return 0;
  }
  if (sub === 'stop') {
    const r = await request({ op: 'stop' }, { connectMs: 300, budgetMs: 2000 });
    process.stdout.write(r?.ok ? 'embedder: stopped\n' : 'embedder: not running\n');
    return 0;
  }
  process.stderr.write('usage: coldstart embed status|stop\n');
  return 2;
}
