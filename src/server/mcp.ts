import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListRootsResultSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListPromptsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { requiredFieldsLine } from '../../hooks/note-shape.mjs';
import type { IndexContext } from '../index-manager.js';
import { getCurrentVersion } from '../daemon-lock.js';
import {
  handleFind,
  handleGetStructure,
} from './tools.js';

// ---------------------------------------------------------------------------
// Tool definitions — shared between the stdio server and HTTP daemon sessions
// ---------------------------------------------------------------------------
export const TOOL_DEFINITIONS = [
  {
    name: 'find',
    description:
      'Locate the files relevant to a task. Pass `query` = EVERY salient identifier from the task (symbol names, domain nouns, the rare token you half-remember) — not one distilled keyword. Recall is bounded by the terms you give: a one-token query cannot out-rank lookalikes, so over-supply rather than under-supply. Reach for find BEFORE Read/Grep/Glob.\n\n' +
      'HOW IT WORKS: find greps every term across the repo body AND matches declared names (filenames, path segments, exported symbols), then ranks files by DISTINCT-TERM COVERAGE — the file that covers MORE of your query rises above its lookalikes. This catches body-level matches (nested defs, dynamic refs, string literals) that a declared-name index misses.\n\n' +
      'OUTPUT: a ranked page. Top files get an inline preview — their indexed symbols (with line ranges) plus the body lines where your rare terms CLUSTER (def/class/assignment lines first), so you often answer WITHOUT a follow-up Read. Lower-ranked files list as bare paths. Prose/doc and stylesheet matches are partitioned into secondary lists so they do not crowd out source. Related files (sharing a rare identifier with a top hit, no import edge between them) are surfaced as first-class neighbors.\n\n' +
      'NAMING: case- and separator-insensitive (`LoadStaging` ≡ `load_staging`). It does NOT expand synonyms or plurals for you — that is your job: if the concept could be named two ways, pass both tokens.\n\n' +
      'AFTER THE RESULT:\n' +
      '1. A path + its inline symbols/preview answer the question → done, no Read needed.\n' +
      '2. Path looks right but you need shape/usage → `gs` on it (symbols + imports + per-symbol callers + importers in one shot).\n' +
      '3. "no indexed file contains any of [...]" → those identifiers do not exist in the repo; reformulate or grep for a phrase/regex find cannot index. Do not grep spelling variants of a token find already reported absent.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Space-separated identifiers for the thing you are looking for — pass every salient token from the task, not one keyword. camelCase/snake_case both accepted. More discriminating tokens = sharper ranking.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'gs',
    description:
      'Drill into a known file. Returns these sections as compact text:\n' +
      '- Symbols — top-level + per-class methods (name, kind, line range, extends/implements). With cross-file callers attached per exported symbol (inline if 1 caller; newline-per-caller block if ≥2). For huge files (>20 symbols, no `match`), symbols are reordered by caller count (most-used first) and truncated to top 15.\n' +
      '- Imports — 1-hop internal outbound dependencies (library imports stripped).\n' +
      '- Importers — 1-hop reverse: files in this repo that import this one. With `match`, additionally lists EVERY indexed file (importer or not, any language) whose CONTENT references the matched term even when its filename does not (a registry, admin, or config file using the symbol — or a frontend file referencing a backend name). That subsection IS the complete "who uses <symbol>" answer: it is exhaustive over indexed content, so a subsystem absent from it does NOT use the symbol — do not grep to enumerate or re-verify use-sites, and do not keep hunting in subsystems the section rules out.\n' +
      '- Edited together — files that keep changing in the SAME COMMITS as this one, from git history, shown with the count as evidence ("changed together in 14 of this file\'s 17 commits"). This is a HABIT, not a dependency: no import or call edge connects them, so do not go looking for one. It is frequently what an edit here forgets — a sibling implementation with a shared interface, a test in another language, a doc or template that has to stay in sync. Files connected to this one by an import edge are omitted here, so everything shown is a file the graph did NOT give you. Rendered in EVERY view, including a narrowed one. Absent = no git history yet (a new file, a shallow clone) or nothing pairs strongly enough.\n' +
      '- Related — files sharing rare identifier/string-literal tokens with this file (with `match`: with the matched symbols\' code region), shown only when NO import edge connects them. These are name-reference relations the import graph cannot see — Django migrations↔models, config-by-name registration, cross-language (JS↔Python) pairs. Treat them as first-class neighbors: the shared token shown is the reason they are related. Rendered in EVERY view, including a narrowed one.\n' +
      'Use this AFTER find surfaces a candidate file. This is the right tool for "who uses this file" / "who calls this symbol" — no separate call needed.\n\n' +
      '`view` controls which sections you get (default `full` = all of them). `symbols`, `imports`, `importers`, `callers` each return one section in isolation when you want a byte-light answer.\n\n' +
      'For god-files (large classes, large routers, large config modules), pass `match` to filter symbols/imports/importers/callers to one area — e.g. `match: "auth"` or `match: "/^handle/"`. Substring is case-insensitive; wrap in slashes for regex.\n\n' +
      'Prefer this over Read when you need shape, neighbors, or usage. Reach for Read only for implementation details inside a method body. If you have called gs on 5+ files for one question, you are enumerating — go back to find with a sharper `path` glob or a different concept token instead.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Relative path to the file (e.g. "src/auth/service.ts"). Suffix matches are accepted.',
        },
        match: {
          type: 'string',
          description: 'Filter all sections by name. Substring (case-insensitive) by default; use `|` to OR substrings (`match: "resource|tile"`); wrap in slashes for regex (`match: "/^handle/"`). Use this on large/god-files to avoid a wall of output — e.g. `match: "tile"` on a big models.py reduces output to just tile-related symbols, their callers, and matching imports/importers.',
        },
        view: {
          type: 'string',
          enum: ['full', 'symbols', 'imports', 'importers', 'callers'],
          description: 'Which sections to return. Default "full" = symbols (with inline callers) + imports + importers. Use one of the narrower views to halve or quarter the output when you know what you need: "symbols" (shape only, no callers), "imports" (outbound only), "importers" (inbound only), "callers" (per-symbol callers in expanded form, every symbol incl. private methods, same-file callers as L<line>; no symbol shape).',
        },
        symbol: {
          type: 'string',
          description: 'Deliver the BODY of the named symbol(s) inline, sliced from their indexed line range — so you read a method WITHOUT a Read at a guessed offset. Comma/pipe-separate names (`serialize,restore_state`). A bare name matches the method (`serialize` → `Graph.serialize`). Each body is followed by `callers:`/`calls:` POINTERS (file + line range) so the next hop is one more `gs --symbol` call, not a windowed Read. Use this the moment a file’s symbol list shows the method you need — it replaces the read-at-offset hunt on god-files. If the name is NOT a declared symbol (a runtime/template-injected value, a string key, a config token), it falls back to an in-tool GREP: returns the body lines where the token appears, with context — so you never shell out to grep. Overrides `view`/`match`.',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'kb_search',
    description:
      'Ask a QUESTION about this repo when you know what you want to learn but not where it lives. Returns the NOTEBOOK notes past agents wrote here (file purposes, cross-file flows, lessons, absences) AND the code files ranked for your question. Use `find` instead when you already know the exact names.\n\n' +
      'Each note shows a freshness stamp computed against the CURRENT code and its note file path (open it for the full note): [fresh] = the cited file is byte-identical to when the note was verified; [evidence changed: <path>] = that file drifted since, re-verify before relying on it (and correct the note if it proved wrong: kb_write).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'One sentence: what you want to know, in plain words, plus the identifiers you already know (e.g. "how does the keeper decide between patching and rebuilding the index after a branch switch").',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'kb_lookup',
    description:
      'Read everything the NOTEBOOK knows at ONE exact address — the file you are about to edit. Address-keyed, not concept-keyed: unlike kb_search (fuzzy, ranked), this filters notes by exact anchor path, so it is exhaustive at that path. Returns the file note\'s facets, every cross-file flow that passes THROUGH this file, and lessons/absences anchored here — each with a live freshness stamp against the current code.\n\n' +
      'Reach for this the moment you have DECIDED on a file and are about to modify it: it surfaces the flow you might break, the absence you are about to violate, the rationale for the code\'s shape. A clean result ("nothing known here") is itself a positive signal — proceed. Anything marked [evidence changed: <path>] drifted since it was verified; re-verify before relying on it, and correct the note with kb_write if it proved wrong. Pass an optional `symbol` to narrow to one top-level symbol at that path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Exact repo-relative path of the file (e.g. "src/auth/service.ts").',
        },
        symbol: {
          type: 'string',
          description: 'Optional top-level symbol name to narrow the lookup to notes anchored at that symbol.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'kb_write',
    description:
      'Save or correct NOTEBOOK notes after finishing real work here — you have the files in context, so no future agent is better placed to record what you learned. Write a file note (what a file is for), a flow note (how a task spans files), or an absence lesson (a confirmed "there is no X"). Pass `specs` (an ARRAY of specs) to write ALL your notes in ONE call — malformed notes are reported together instead of one hiding the rest, and the result ends with a coverage line naming any worked files still without a note; pass `spec` (a single object) for a one-off. Also the tool to FIX or RETRACT a note you used that proved wrong: `op: "put"` replaces; `op: "retract"` with `target: {kind: "note"}` removes the whole note (or `target: {kind: "anchor"|"facet"|"invariant"|"behavior"|"feature", key: "<value>"}` removes one part).\n\n' +
      'TWO-PHASE reuse gate: a flow/lesson `spec` sent WITHOUT an `id` first searches the notebook for the same concept. If plausible matches exist, kb_write returns `{status:"candidates", candidates:[...]}` INSTEAD of writing — re-call with `into: "<id>"` to merge into an existing note, or `is_new: true` to declare a genuinely new one. This makes note identity reliable (matching, not guessing an exact title). File notes skip the gate (id derives from the path).\n\n' +
      'The `spec` shape: `type` ("file"|"flow"|"lesson", or sugar "file-hub"/"file-single"), `title`, `summary`, `anchors` ([{path, symbols?}] — the addresses the note is about, which drive freshness), plus type-specific fields (file: facets/character; flow: steps/verified; lesson: kind:"absence"/scope/body). Call with NO arguments to get the full spec guide.\n\n' +
      // Rendered from hooks/note-shape.mjs, not restated, so it cannot drift.
      `${requiredFieldsLine()}\n\n` +
      'This tool WRITES to the repo notebook; it never commits to git — publishing notes is a human-only step (`coldstart kb commit`).',
    inputSchema: {
      type: 'object',
      properties: {
        spec: {
          type: 'object',
          description: `A single note spec (JSON object). Fields: type, title, summary, anchors:[{path,symbols?}], and type-specific fields (facets/character for file; steps/verified for flow; kind/scope/body for lesson). ${requiredFieldsLine()} Omit \`id\` on a new flow/lesson to trigger the reuse gate. Use \`specs\` instead to write several notes at once.`,
        },
        specs: {
          type: 'array',
          items: { type: 'object' },
          description: 'The capture path: an ARRAY of note specs (each the same shape as `spec`), written in ONE call. Order flows before the file notes that reference them. Well-formed notes are written; malformed ones are reported together (not atomic — a bad note never silences a good one); the result ends with a coverage line naming any worked file still without a note. Prefer this over many single-`spec` calls.',
        },
        into: {
          type: 'string',
          description: 'Phase-2 answer: merge this write into the existing note with this id (from a prior `candidates` response).',
        },
        is_new: {
          type: 'boolean',
          description: 'Phase-2 answer: declare this a genuinely new concept, bypassing the candidate matches from a prior `candidates` response.',
        },
        session: {
          type: 'string',
          description: 'Optional session id (given in a capture prompt). Enables the flow-evidence check: a flow whose step files this session never actually read gets a warning.',
        },
        agent: {
          type: 'string',
          description: 'Optional agent id (given in a capture prompt, alongside session). Selects THIS agent stream\'s durable worklist for the coverage line so a subagent does not clear the main agent\'s list. Defaults to "main".',
        },
        decision: {
          type: 'string',
          enum: ['none', 'new', 'update'],
          description: 'Capture prompt\'s FLOW DECISION: what you decided about flow notes this capture (created a new one, updated an existing one, or none). Recorded for measurement only. May be sent without `specs` when you wrote no notes at all.',
        },
        decision_id: { type: 'string', description: 'With `decision`: the flow note id you created or updated.' },
        why: { type: 'string', description: 'With `decision`: one clause on why.' },
      },
      required: [],
    },
  },
  {
    name: 'kb_status',
    description:
      'Notebook overview: how many notes exist (by type: file/flow/lesson), how many are flagged stale (their anchored files drifted since verification), and how many are superseded/retracted. Pass `paths` (array of repo-relative paths) to instead list the notes anchored at each of those exact paths with their freshness state — a quick "is anything known here?" check across several files at once.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repo-relative paths. When given, returns per-path anchored notes + freshness instead of the whole-notebook overview.',
        },
      },
    },
  },
  {
    name: 'kb_repair',
    description:
      'List the notebook notes that are WRITTEN BUT UNFINDABLE — missing the fields a note cannot be retrieved without (anchor symbols, a flow\'s verified paths). Notes written before those fields were required are correct but unreachable, and this is how they get found.\n\n' +
      'Returns a worklist, never a change: repairing is your work, because every gap needs a judgement about the code (which words a reader would search for, which symbols the note is actually about, which files you can honestly claim to have read). Fix each one with kb_write, passing the note\'s `id` — fields merge, so nothing already in the note is lost.\n\n' +
      'A clean notebook returns "Nothing to repair here." Run it when the user asks to repair, fix, or clean up the notebook.',
    inputSchema: { type: 'object', properties: {} },
  },
] as const;

// ---------------------------------------------------------------------------
// Shared handler registration — used by stdio server and HTTP daemon sessions
// ---------------------------------------------------------------------------
export interface McpServerOptions {
  /** Custom cache dir (--cache-dir) — kb_search reads the keeper's
   *  kb-notes.json from there; without it, the default cache dir. */
  cacheDir?: string;
}

export function registerToolHandlers(
  server: Server,
  getContext: () => Promise<IndexContext>,
  opts: McpServerOptions = {},
): void {
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS,
  }));

  // Stubs backing the empty resources/prompts capabilities declared in
  // createMcpServer — coldstart exposes tools only.
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [] }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [] }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const params = (args ?? {}) as Record<string, unknown>;

    let ctx: IndexContext;
    try {
      ctx = await getContext();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Index build failed — restart the MCP server.';
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: msg }) }],
        isError: true,
      };
    }
    const { index, isRebuilding } = ctx;
    try {
      let result: object;

      switch (name) {
        case 'find':
          result = await handleFind(index, {
            query: (params['query'] ?? params['domain_filter']) as string | undefined,
          });
          break;

        case 'gs': {
          // Re-read per call rather than caching: this server is long-lived and
          // the keeper rewrites the sidecar whenever HEAD moves, so a cached copy
          // would go stale across a branch switch. Small JSON, sync read.
          const { loadCoChange } = await import('../indexer/cochange.js');
          result = handleGetStructure(index, {
            file_path: (params['file_path'] ?? params['file'] ?? params['file_name']) as string,
            match: params['match'] as string | undefined,
            symbol: params['symbol'] as string | undefined,
            view: params['view'] as 'full' | 'symbols' | 'imports' | 'importers' | 'callers' | undefined,
          }, loadCoChange(index.rootDir));
          break;
        }

        case 'kb_search': {
          // Same page as CLI `kb search` (src/kb/ask.ts): notes + code files for a question.
          const { kbAsk, renderAskPage } = await import('../kb/ask.js');
          const { loadKbNotesIndex } = await import('../kb/notes-index.js');
          const query = String(params['query'] ?? '');
          if (!query.trim()) {
            result = { error: 'kb_search needs a `query`' };
            break;
          }
          const a = await kbAsk(index.rootDir, index, query, { notesIndex: loadKbNotesIndex(index.rootDir, opts.cacheDir), surface: 'mcp' });
          result = { __rawText: renderAskPage(a) };
          break;
        }

        case 'kb_lookup': {
          const { kbLookup, renderLookup } = await import('../kb/lookup.js');
          const path = String(params['path'] ?? params['file_path'] ?? params['file'] ?? '');
          if (!path.trim()) {
            result = { error: 'kb_lookup needs a `path` (exact repo-relative file path)' };
            break;
          }
          const symbol = params['symbol'] ? String(params['symbol']) : undefined;
          const lookup = kbLookup(index.rootDir, path, symbol);
          result = { __rawText: renderLookup(lookup) };
          break;
        }

        case 'kb_write': {
          const { initSkeleton } = await import('../kb/store.js');
          const { writeGuideMcp } = await import('../kb/write-guide.js');
          const { kbWriteBatch } = await import('../kb/write-batch.js');
          // `specs` (array) is the capture path — all notes in one call, errors
          // reported together, coverage finalized once. `spec` (object) stays a
          // batch of one for a single/manual write. Neither → the full guide.
          const rawSpecs = params['specs'] ?? params['spec'];
          const isBatch = Array.isArray(rawSpecs);
          // FLOW DECISION (same metric line as CLI `kb write --decision` / `kb flow-decision`), alone or with the write
          const decision = String(params['decision'] ?? '');
          if (['none', 'new', 'update'].includes(decision)) {
            const { logMetric, notebookExists } = await import('../kb/store.js');
            if (notebookExists(index.rootDir)) logMetric(index.rootDir, 'capture', {
              event: 'flow-decision', decision,
              id: params['decision_id'] ? String(params['decision_id']) : undefined,
              why: params['why'] ? String(params['why']) : undefined,
              session: params['session'] ? String(params['session']) : undefined,
            });
            if (rawSpecs === undefined || rawSpecs === null) { result = { status: 'recorded', decision }; break; }
          }
          if (rawSpecs === undefined || rawSpecs === null
            || (!isBatch && (typeof rawSpecs !== 'object'))) {
            result = { __rawText: writeGuideMcp() };
            break;
          }
          const specs = (isBatch ? rawSpecs : [rawSpecs]) as import('../kb/write.js').WriteSpec[];
          if (!specs.length) { result = { __rawText: writeGuideMcp() }; break; }
          initSkeleton(index.rootDir); // first write creates the notebook
          const batch = await kbWriteBatch(index.rootDir, specs, {
            into: params['into'] ? String(params['into']) : undefined,
            isNew: Boolean(params['is_new']),
            session: params['session'] ? String(params['session']) : undefined,
            agent: params['agent'] ? String(params['agent']) : undefined,
          });
          // same ping as CLI `kb write` (it used to wait for the next keeper save or prompt)
          if (batch.outcomes.some((o) => o.status === 'written')) {
            const { notifyEmbedder, repoCacheDir } = await import('../../hooks/embed-client.mjs');
            void notifyEmbedder('notes-changed', index.rootDir, repoCacheDir(index.rootDir), {}, { optIn: false }).catch(() => {});
          }
          if (!isBatch) {
            // Single-spec result stays shape-compatible with the pre-batch tool.
            const o = batch.outcomes[0];
            if (o.status === 'error') result = { error: o.message };
            else if (o.status === 'candidates') {
              result = {
                status: 'candidates',
                candidates: o.candidates,
                message: `${o.message} Re-call kb_write with the same spec plus \`into: "<id>"\` to merge into one of these, or \`is_new: true\` to create a new note.`,
              };
            } else {
              result = {
                status: 'written', op: o.op, id: o.id, warnings: o.warnings ?? [],
                ...(batch.coverage ? { coverage: batch.coverage } : {}),
              };
            }
          } else {
            result = {
              status: 'batch',
              written: batch.written,
              errors: batch.errors,
              candidates: batch.candidates,
              results: batch.outcomes,
              ...(batch.coverage ? { coverage: batch.coverage } : {}),
            };
          }
          break;
        }

        // Parity with `coldstart kb repair`: same detection, same worklist text
        // (and the same mechanical symbol backfill run first), so the
        // instructions are not something one wrapper happens to say.
        case 'kb_repair': {
          const { planRepairs, repairWorklist, mechanicalSymbolRepair } = await import('../kb/repair.js');
          const mechanical = await mechanicalSymbolRepair(index.rootDir);
          const report = planRepairs(index.rootDir);
          const prefix = mechanical.fixed.length
            ? `kb repair: mechanically backfilled anchor symbols (from the code index — no judgement `
              + `needed) on ${mechanical.fixed.length} note${mechanical.fixed.length === 1 ? '' : 's'}:\n`
              + mechanical.fixed.map((f) => `  - ${f.note} (${f.path}): ${f.symbols.join(', ')}`).join('\n') + '\n\n'
            : '';
          result = { __rawText: prefix + repairWorklist(report) };
          break;
        }
        case 'kb_status': {
          const { loadAll } = await import('../kb/store.js');
          const { stampAnchors } = await import('../kb/freshness.js');
          const { notes, warnings } = loadAll(index.rootDir);
          const paths = Array.isArray(params['paths'])
            ? (params['paths'] as unknown[]).map((p) => String(p)).filter(Boolean)
            : undefined;
          if (paths?.length) {
            result = {
              paths: paths.map((p) => ({
                path: p,
                notes: notes
                  .filter((n) => n.anchors.some((a) => a.path === p))
                  .map((n) => ({
                    id: n.id, type: n.type, title: n.title, status: n.status,
                    state: stampAnchors(index.rootDir, n.anchors.filter((a) => a.path === p))[0]?.state ?? 'unverified',
                  })),
              })),
            };
          } else {
            const byType = { file: 0, flow: 0, lesson: 0 };
            let flagged = 0, superseded = 0;
            for (const n of notes) {
              byType[n.type]++;
              if (n.status !== 'active') superseded++;
              else if (stampAnchors(index.rootDir, n.anchors).some((s) => s.state === 'changed' || s.state === 'missing')) flagged++;
            }
            result = { total: notes.length, byType, flagged, superseded, warnings: warnings.length };
          }
          break;
        }

        default:
          result = { error: `Unknown tool: ${name}` };
      }

      // _indexStatus deliberately dropped: per-call byte savings on hot path; if
      // the agent needs a stale-snapshot warning it is one query away via GO.
      void isRebuilding;

      const isError = 'error' in result;
      const rawText = (result as { __rawText?: string }).__rawText;
      return {
        content: [{ type: 'text', text: rawText !== undefined ? rawText : JSON.stringify(result, null, 2) }],
        isError,
      };
    } finally {
      ctx.release?.(); // a per-call index.db snapshot ends its read transaction (the keeper's checkpoints need that)
    }
  });
}

// Server-level guidance, sent ONCE in the initialize result — not per call, so
// this is the right home for setup/lifecycle notes that would otherwise have to
// ride on every tool description (which load into context every session).
// Registry-installed users never run `coldstart init`, so they get the tools with
// no hooks: no automatic capture, no recall. Nothing else tells them.
export const SERVER_INSTRUCTIONS = [
  'coldstart answers "which files are relevant to this task?" from a static index (`find`, `gs`) and keeps a durable NOTEBOOK of notes past agents wrote about this repo (`kb_search`, `kb_lookup`, `kb_write`, `kb_status`, `kb_repair`, `kb_repair_aliases`). Try `kb_search` before `find` when the task may have been worked on here before.',
  '',
  'SETUP: the hooks that capture notes automatically at the end of a task, and surface matching notes when a prompt arrives, are NOT installed by this MCP server. If the user asks why notes are never captured or recalled, tell them to run `coldstart init` once in the repo root (install: `npm i -g @cstart/coldstart`); it wires those hooks for Claude Code, Cursor, or Codex. Every tool here works without it — only the automatic capture and recall are missing.',
].join('\n');

// ---------------------------------------------------------------------------
// Factory — creates a fully wired MCP server (the stdio reader over the cache)
// ---------------------------------------------------------------------------
export function createMcpServer(getContext: () => Promise<IndexContext>, opts: McpServerOptions = {}): Server {
  const server = new Server(
    { name: 'coldstart', version: getCurrentVersion() },
    {
      // resources/prompts are declared EMPTY on purpose. coldstart has neither,
      // and answering `-32601 Method not found` is spec-correct — but directory
      // crawlers (Glama) introspect all three lists in one pass, and at least one
      // treats an error reply as a failed inspection and stores nothing at all,
      // losing the tools it had already read. An empty list costs nothing and
      // cannot be misread. See registerToolHandlers for the stub handlers that
      // make these declarations honest.
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    },
  );
  registerToolHandlers(server, getContext, opts);
  return server;
}

// ---------------------------------------------------------------------------
// Stdio MCP server — traditional single-process mode (--no-daemon)
// ---------------------------------------------------------------------------
export async function startMCPServer(
  onReady: (clientRoots: string[]) => Promise<void>,
  getContext: () => Promise<IndexContext>,
  opts: McpServerOptions = {},
): Promise<void> {
  const server = createMcpServer(getContext, opts);

  // Wait for `notifications/initialized` before originating any request of our
  // own. `server.connect()` resolves when the TRANSPORT opens, not when the
  // handshake completes — asking for roots straight after it put a server→client
  // request on the wire BEFORE we had answered the client's `initialize`, and it
  // carried outbound id 0, which collides with clients that number their own
  // requests from 0. Spec-legal (ids are scoped per requestor) but a client
  // keeping one id table for both directions loses its pending initialize.
  const initialized = new Promise<void>((resolve) => {
    server.oninitialized = () => resolve();
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Don't hang forever on a client that never sends `initialized`.
  await Promise.race([
    initialized,
    new Promise<void>((resolve) => setTimeout(resolve, 2000).unref?.()),
  ]);

  // Handshake done — now ask for roots. Cap at 1s so standalone runs don't stall.
  let clientRoots: string[] = [];
  try {
    const result = await server.request(
      { method: 'roots/list' },
      ListRootsResultSchema,
      { timeout: 1000 },
    );
    if (result && result.roots && result.roots.length > 0) {
      clientRoots = result.roots.map((r: any) => r.uri);
    }
  } catch {
    // Client might not support roots/list, or timed out — proceed with CLI root
  }

  await onReady(clientRoots);
}
