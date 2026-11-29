/**
 * session-facts.mjs — what the recall core (src/retrieve/recall.ts) knows about a session and the notebook's vectors.
 *
 *   parseTranscript — a Claude Code transcript as two streams: events (compact / shown / opened / file) and turns
 *                     (human prompts with their assistant text replies)
 *   sessionFacts    — per-note facts since the last compaction: shown, opened, written, since, justComp, files
 *   notesWithVectors / rankNotes — active notes with their stored vector; cosine CENTRED on the notes' mean
 *
 * These were the learned recall gate's inputs (EmbeddingGemma raw top cosine + these facts, combined by a fitted
 * logistic). The gate is gone (2026-11-29): recall.ts ranks with the retrieval engine and the facts feed its
 * decision matrix instead. Vectors come from the embedder daemon's store (hooks/embedder-daemon.mjs), never embedded
 * here.
 *
 * Claude-only transcript format: Codex and Cursor get no per-note facts yet.
 */

import { readFileSync, readdirSync, existsSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import { DIM, RECIPE, embedKey, vectorsDir } from "./embed-recipe.mjs";
import { repoCacheDir } from "./embed-client.mjs";
import { openReader } from "./vector-store.mjs";


// ---------------------------------------------------------------- notes

/** The note text the pilot embedded ("clean"): body minus links to other
 *  notes, wikilinks and backticked file paths. Verbatim from texts-clean.ts. */
export const cleanBody = (body) => body
  .replace(/\n## Part of\n[\s\S]*?(?=\n## |$)/g, "\n")
  .replace(/\[\[[^\]]+\]\]/g, "")
  .replace(/`[^`\s]*\/[^`\s]*`\s*(—|-)?\s*/g, "")
  .replace(/\n{3,}/g, "\n\n").trim();

/** Active notes from the rendered markdown: id, file stem, anchor paths, and
 *  the hash of the exact text the model sees. */
export function readActiveNotes(root) {
  const dir = join(root, ".coldstart", "notebook", "notes");
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md") || f === "_index.md") continue;
    let md;
    try { md = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    const fm = md.match(/^---\n([\s\S]*?)\n---\n/);
    if (!fm || !/^status: active$/m.test(fm[1])) continue;
    const id = fm[1].match(/^id: (.+)$/m)?.[1]?.trim();
    if (!id) continue;
    const anchors = [];
    for (const m of fm[1].matchAll(/^\s*- (\{"path".*\})\s*$/gm)) { try { anchors.push(JSON.parse(m[1]).path); } catch { /* skip */ } }
    const text = cleanBody(md.slice(fm[0].length).trim());
    out.push({ id, file: f.slice(0, -3), anchors, text });
  }
  return out;
}

/** Active notes with their stored vector. An EDITED note the daemon hasn't re-embedded yet uses its previous vector
 *  (`fallback: true`, counted in `stale`); `missing` = notes with no vector at all (new since the last embed). */
export function notesWithVectors(root, cacheDir = repoCacheDir(root)) {
  const notes = readActiveNotes(root);
  const keys = notes.map((n) => embedKey("note_doc", n.text));
  const got = openReader(vectorsDir(cacheDir), { recipe: RECIPE, dim: DIM })
    .getWithFallback(notes.map((n, i) => ({ key: keys[i], kind: "note", id: n.id })));
  const ready = [], missing = [];
  let stale = 0;
  notes.forEach((n, i) => {
    const g = got.get(keys[i]);
    if (!g) { missing.push(n); return; }
    if (g.fallback) stale++;
    ready.push({ ...n, vec: g.vec, ...(g.fallback ? { fallback: true } : {}) });
  });
  return { ready, missing, stale };
}

// ---------------------------------------------------------------- transcript

// Same rules as coldstart-rag scripts/extract-turns.ts: a "turn" is a prompt
// the human typed, its reply is the assistant's TEXT in that turn.
const stripNoise = (s) => s
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
  .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/g, "")
  .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, "")
  .trim();
export const notHuman = (s) => !s
  || /^<(command-|local-command|bash-|task-notification)/.test(s)
  || s.startsWith("Caveat:")
  || s.startsWith("[Request interrupted")
  || s.startsWith("This session is being continued from a previous conversation");
export const cleanPrompt = (s) => stripNoise(String(s ?? ""));

const NOTE_PATH_RE = /notebook\/notes\/([^\s\\"`)]+?)\.md/g;
const EDIT_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit"]);

/**
 * Parse a Claude Code transcript into the pilot's two streams:
 *   events — compact | shown (a note path in any NON-assistant line: hook
 *            injections, tool results) | opened (agent Read/Edit of a note
 *            file) | file (agent Read/Edit/Write of a repo file, repo-relative)
 *   turns  — human prompts with their assistant text replies
 * Only lines strictly before `beforeTs` (ISO) when given — the replay/parity
 * path; live, the current prompt is not a turn yet.
 */
export function parseTranscript(text, root, beforeTs) {
  const prefix = root.endsWith("/") ? root : root + "/";
  const events = [], turns = [];
  let cur = null;
  for (const l of text.split("\n")) {
    if (!l) continue;
    // Cheap pre-filter: most lines are tool results / attachments with none
    // of the markers we need; skip JSON.parse for them.
    const isUser = l.includes('"type":"user"'), isAsst = l.includes('"type":"assistant"');
    const hasNote = l.includes("notebook/notes/"), isComp = l.includes("compact_boundary");
    if (!isUser && !isAsst && !hasNote && !isComp) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const ts = e.timestamp;
    if (!ts || (beforeTs && ts >= beforeTs)) continue;
    if (e.type === "system" && e.subtype === "compact_boundary") { events.push({ ts, kind: "compact" }); continue; }
    if (e.type !== "assistant" && hasNote) for (const m of l.matchAll(NOTE_PATH_RE)) events.push({ ts, kind: "shown", v: m[1] });
    const c = e.message?.content;
    if (e.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        if (b.type !== "tool_use" || !b.input?.file_path || !EDIT_TOOLS.has(b.name)) continue;
        const raw = String(b.input.file_path);
        if (!raw.startsWith(prefix)) continue;
        const p = raw.slice(prefix.length), nm = p.match(/^\.coldstart\/notebook\/notes\/(.+)\.md$/);
        events.push(nm ? { ts, kind: "opened", v: nm[1] } : { ts, kind: "file", v: p });
      }
    }
    if (e.isSidechain || e.isMeta) continue;
    if (e.type === "user") {
      const raw = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n") : "";
      if (Array.isArray(c) && c.some((b) => b.type === "tool_result")) continue;
      const clean = stripNoise(raw);
      if (notHuman(clean)) continue;
      cur = { ts, prompt: clean, reply: "" };
      turns.push(cur);
    } else if (e.type === "assistant" && cur && Array.isArray(c)) {
      for (const b of c) if (b.type === "text") cur.reply += (cur.reply ? "\n" : "") + b.text;
    }
  }
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { events, turns };
}

/** First-line timestamp of each note's raw log = when the note was created. */
function createdAt(root, file) {
  try {
    const fd = openSync(join(root, ".coldstart", "notebook", ".raw", `${file}.jsonl`), "r");
    try {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, 0);
      return JSON.parse(buf.subarray(0, n).toString("utf8").split("\n")[0]).ts ?? null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** The six session facts about the #1 note (+ "opened"), as the pilot
 *  computed them. `nowTs` = the prompt's time (ISO). */
export function sessionFacts({ events, turns }, note, root, nowTs) {
  const comps = events.filter((e) => e.kind === "compact");
  const lastC = comps.at(-1)?.ts ?? "";
  const since = events.filter((e) => e.ts > lastC);
  // Pilot quirk kept for parity: "session start" = the first EVENT, not the
  // first transcript line.
  const start = events[0]?.ts ?? nowTs;
  const prior = turns.filter((t) => t.ts > lastC).length;
  const prevTurn = turns.at(-1)?.ts ?? "";
  const match = (e) => e.v === note.file || e.v === note.id;
  const cr = createdAt(root, note.file) ?? createdAt(root, note.id);
  return {
    shown: +since.some((e) => e.kind === "shown" && match(e)),
    opened: +since.some((e) => e.kind === "opened" && match(e)),
    written: +(!!cr && cr >= start && cr < nowTs && !comps.some((c) => c.ts > cr)),
    since: Math.log1p(prior),
    justComp: +(comps.length > 0 && lastC > prevTurn),
    files: +since.some((e) => e.kind === "file" && note.anchors.includes(e.v)),
  };
}

// ---------------------------------------------------------------- scoring

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function centerer(vecs) {
  const dim = vecs[0].length, mu = new Float64Array(dim);
  for (const v of vecs) for (let i = 0; i < dim; i++) mu[i] += v[i] / vecs.length;
  return (v) => { const c = Float64Array.from(v, (x, i) => x - mu[i]); const n = Math.hypot(...c) || 1; return c.map((x) => x / n); };
}

/** Rank notes for a query vector: centred cosine for the order, raw cosine
 *  kept for the gate's `top` feature. */
export function rankNotes(qv, notes) {
  const ctr = centerer(notes.map((n) => n.vec)), qc = ctr(qv);
  return notes.map((n) => ({ n, c: dot(qc, ctr(n.vec)), r: dot(qv, n.vec) })).sort((a, b) => b.c - a.c);
}
