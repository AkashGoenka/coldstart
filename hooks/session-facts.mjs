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
 * Three transcript formats, one shape: parseClaudeTranscript (parseTranscript), parseCodexTranscript,
 * parseCursorTranscript → { events, turns }; parseHostTranscript picks by host. What each host CAN'T give:
 *   Codex  — nothing missing: ISO timestamp per record, hook context recorded as a developer message, compaction as
 *            a `compacted` record. Shell-only tools, so opened/file come from evidence.mjs's command classifier.
 *   Cursor — no per-record timestamps (only the minute-resolution <timestamp> inside each user query, so event times
 *            are synthetic: turn time + ordinal ms), injected additional_context and tool results are NOT written to
 *            the transcript (so no `shown` events — the hook's seen state covers those), no known compaction marker.
 */

import { readFileSync, readdirSync, existsSync, openSync, readSync, closeSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { codexToolClaims, cursorToolClaims, TIER } from "./evidence.mjs";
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
  || /^<(command-|local-command|bash-|task-notification|hook_prompt)/.test(s)
  || s.includes("<!-- coldstart:capture-")
  || /^You have completed (?:work|a task now) and (?:have )?gathered knowledge/.test(s) // capture prompt (Cursor followup / Codex Stop)
  || s.startsWith("The following is the Codex agent history whose request action you are assessing")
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
  return { events: sortEvents(events), turns };
}

/** A transcript file's text; Codex compresses finished rollouts to `.jsonl.zst` (a resumed thread may hand one). */
export function readTranscriptFile(path) {
  const buf = readFileSync(path);
  if (!path.endsWith(".zst")) return buf.toString("utf8");
  return typeof zlib.zstdDecompressSync === "function" ? zlib.zstdDecompressSync(buf).toString("utf8") : "";
}

/** A tool call's claims → opened (a note file read or edited) / file (a repo file read or edited). Mentions and
 *  `coldstart gs` don't count, matching the Claude parser's Read/Edit/Write rule. */
function claimEvents(claims, ts, events) {
  for (const c of claims) {
    if (c.tier < TIER.read) continue;
    const nm = c.rel.match(/^\.coldstart\/notebook\/notes\/(.+)\.md$/);
    if (nm) events.push({ ts, kind: "opened", v: nm[1] });
    else if (!c.rel.startsWith(".coldstart/")) events.push({ ts, kind: "file", v: c.rel }); // worklists, capture instructions: not repo files
  }
}

const sortEvents = (events) => events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

/** Codex wraps prompts that carry context: ambient blocks (`<in-app-browser-context>…</…>`), attached files /
 *  review findings / referenced chats (`# Files mentioned by the user: …`), each followed by `## My request for
 *  Codex:` or `## My request:` and then the typed prompt. Keep what follows the last such header. */
function codexPrompt(raw) {
  let s = String(raw ?? "");
  const hs = [...s.matchAll(/(?:^|\n)## My request(?: for Codex)?:[ \t]*\n?/g)];
  if (hs.length) { const h = hs.at(-1); s = s.slice(h.index + h[0].length); }
  s = s.trim();
  let m;
  while ((m = s.match(/^<([a-z][\w-]*)[^>]*>[\s\S]*?<\/\1>\s*/))) s = s.slice(m[0].length);
  return stripNoise(s);
}

/**
 * Parse a Codex rollout (verified on 0.118 → 0.163 rollouts, 2026-11-29):
 *   turns  — the human prompt is `event_msg item_completed {item:{type:"UserMessage"}}` (older: `event_msg
 *            user_message`); `response_item message role:user` is NOT used — it also carries injected
 *            <environment_context>, AGENTS.md and plugin lists. Reply = assistant `output_text`.
 *   events — compact (`compacted` record) | shown (a note path in any response_item that isn't the agent's own
 *            message or tool call: hook developer messages, tool outputs) | opened/file (tool calls via
 *            evidence.mjs codexToolClaims).
 */
export function parseCodexTranscript(text, root, beforeTs) {
  const events = [], turns = [];
  let cur = null;
  for (const l of text.split("\n")) {
    if (!l || l[0] !== "{") continue;
    const hasNote = l.includes("notebook/notes/");
    if (!hasNote && !l.includes("UserMessage") && !l.includes('"user_message"') && !l.includes('"role":"assistant"')
      && !l.includes('"compacted"') && !l.includes('_call"')) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const ts = e.timestamp;
    if (!ts || (beforeTs && ts >= beforeTs)) continue;
    const p = e.payload ?? {};
    if (e.type === "compacted") { events.push({ ts, kind: "compact" }); continue; }
    if (e.type === "response_item") {
      if (p.type === "custom_tool_call" || p.type === "function_call") { claimEvents(codexToolClaims(p, root), ts, events); continue; }
      if (p.type === "message" && p.role === "assistant") {
        if (cur && Array.isArray(p.content)) for (const b of p.content) if (b?.type === "output_text" && b.text) cur.reply += (cur.reply ? "\n" : "") + b.text;
        continue;
      }
      if (hasNote) for (const m of l.matchAll(NOTE_PATH_RE)) events.push({ ts, kind: "shown", v: m[1] });
      continue;
    }
    if (e.type !== "event_msg") continue;
    let raw = null;
    if (p.type === "item_completed" && p.item?.type === "UserMessage") {
      raw = (p.item.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");
    } else if (p.type === "user_message" && typeof p.message === "string") raw = p.message;
    if (raw === null) continue;
    const clean = codexPrompt(raw);
    if (notHuman(clean)) continue;
    cur = { ts, prompt: clean, reply: "" };
    turns.push(cur);
  }
  return { events: sortEvents(events), turns };
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** Cursor's `<timestamp>Wednesday, Nov 11, 2026, 12:40 AM (UTC+5:30)</timestamp>` → epoch ms (minute resolution). */
export function cursorTimestamp(text) {
  const m = String(text).match(/<timestamp>[^,<]*,\s*([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4}),\s*(\d{1,2}):(\d{2})\s*([AP]M)\s*\(UTC(?:([+-])(\d{1,2})(?::(\d{2}))?)?\)\s*<\/timestamp>/i);
  if (!m) return null;
  const mon = MONTHS[m[1].toLowerCase()];
  if (mon === undefined) return null;
  let h = +m[4] % 12;
  if (m[6].toUpperCase() === "PM") h += 12;
  const off = m[7] ? (m[7] === "-" ? -1 : 1) * ((+m[8]) * 60 + (+(m[9] ?? 0))) : 0;
  return Date.UTC(+m[3], mon, +m[2], h, +m[5]) - off * 60000;
}

/**
 * Parse a Cursor agent transcript (`~/.cursor/projects/<slug>/agent-transcripts/<id>/<id>.jsonl`, records
 * `{role, message:{content}}`, verified 2026-11-29):
 *   turns  — a user record whose text holds `<user_query>…</user_query>` (other user records are injected context,
 *            e.g. <available_subagent_types>); time from its `<timestamp>`. Reply = assistant text blocks.
 *   events — opened/file only (tool_use via evidence.mjs cursorToolClaims). Times are synthetic and monotonic:
 *            the turn's minute + 1 ms per record, so ordering holds and note-creation compares stay minute-true.
 * `beforeTs` as in parseTranscript.
 */
export function parseCursorTranscript(text, root, beforeTs) {
  const events = [], turns = [];
  let cur = null, last = null;
  const next = (base) => { last = base !== null && (last === null || base > last) ? base : last === null ? null : last + 1; return last; };
  for (const l of text.split("\n")) {
    if (!l || l[0] !== "{") continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const c = e.message?.content;
    if (!Array.isArray(c)) continue;
    if (e.role === "user") {
      const raw = c.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
      const q = raw.match(/<user_query>([\s\S]*?)<\/user_query>/);
      const ms = next(cursorTimestamp(raw));
      if (!q || ms === null) continue;
      const ts = new Date(ms).toISOString();
      if (beforeTs && ts >= beforeTs) break;
      const clean = stripNoise(q[1]);
      if (notHuman(clean)) { cur = null; continue; }
      cur = { ts, prompt: clean, reply: "" };
      turns.push(cur);
    } else if (e.role === "assistant") {
      const ms = next(null);
      if (ms === null) continue; // before any timestamped prompt: no time to give it
      const ts = new Date(ms).toISOString();
      if (beforeTs && ts >= beforeTs) break;
      for (const b of c) {
        if (b?.type === "tool_use") claimEvents(cursorToolClaims(b, root), ts, events);
        else if (b?.type === "text" && cur && b.text) cur.reply += (cur.reply ? "\n" : "") + b.text;
      }
    }
  }
  return { events: sortEvents(events), turns };
}

/** The host's transcript → { events, turns }. */
export function parseHostTranscript(host, text, root, beforeTs) {
  if (host === "codex") return parseCodexTranscript(text, root, beforeTs);
  if (host === "cursor") return parseCursorTranscript(text, root, beforeTs);
  return parseTranscript(text, root, beforeTs);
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
