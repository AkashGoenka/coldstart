---
paths:
  - "src/retrieve/**"
  - "src/embedder/**"
  - "src/embed-cli.ts"
  - "src/kb/ask.ts"
  - "hooks/embed*"
  - "hooks/vector-store.mjs"
  - "tests/*embed*.test.ts"
  - "tests/vector-store.test.ts"
  - "tests/*retrieve*.test.ts"
  - "tests/*recall*.test.ts"
---

# Embedder daemon and the retrieval engine

Full design: `docs/embedder-system.md` (architecture, components, decisions with evidence). Build log and decisions: `docs/embedder-daemon-design.md`. Read the relevant section before changing behavior here.

## The daemon (`hooks/embedder-daemon.mjs`)

- **One per MACHINE**, serving every repo. Lazily spawned (`ensureEmbedder()` in `hooks/embed-client.mjs`, detached, behind a spawn lock), idle exit after 90 min (`COLDSTART_EMBEDDER_IDLE_MS`). Home: `~/.coldstart/embedder/` (socket, state.json, `enabled` / `disabled` flags).
- Protocol: newline-delimited JSON over a Unix socket (Windows: named pipe). Every reply carries `PROTOCOL` (`hooks/embed-recipe.mjs`); a client that meets an OLDER daemon stops it and spawns a new one (`replaceIfOlder`, pinned by `tests/embed-client-upgrade.test.ts`). Bump `PROTOCOL` whenever an op's contract changes. `stop` is a socket op because Windows has no graceful SIGTERM.
- The daemon holds the ONE tokenizer (Rust `tokenizers`) and plans every text; model work runs in child PROCESSES (`hooks/embed-worker.mjs`: a main lane, and a query lane alive while backfill runs). Processes, not worker_threads: terminating a worker_thread mid-run aborts the whole process.
- Priorities: queries first, then touched files > notes > backfill. Backfill is paced to ~50% duty.
- **Single writer** of the per-repo vector store (`hooks/vector-store.mjs`, under the repo's index cache `vectors/`): append-only segments, `manifest.json` swapped atomically last. Readers (hook, `find`, `kb search`) open the store directly; only query vectors travel over the socket.
- The keeper writes `g<N>-sketches.jsonl` on every save and pings `sketches-saved` (`src/embedder/notify.ts`); `kb write` pings `notes-changed`. A restarted daemon reconciles every registered repo and re-embeds nothing it already has.

## On / off

- `embedderOff()` = `COLDSTART_EMBEDDER=0` or the `disabled` flag (`init --no-embedder`): a kill switch for EVERYTHING, note embeddings included.
- `embedderDisabled()` = off, or not opted in (`COLDSTART_EMBEDDER=1` / the `enabled` flag, set by `init --embedder` or the init prompt). Notes ranking does NOT need the opt-in; file sketches, file re-rank and prompt-time files do.
- Both flags are MACHINE-wide. An e2e run of `init --no-embedder` against the real home turns the embedder off for the user: use a temp `COLDSTART_HOME`.
- Every caller has a fallback and a budget (`request()` never throws, never exceeds its timeout). No daemon, a slow daemon or a missing vector → BM25 / plain find ranking. Never make a surface wait on the daemon.

## Vectors

- **Key = hash(recipe, model, dtype, role, text).** `RECIPE` in `hooks/embed-recipe.mjs` names everything besides the text that changes a vector (pooling, `TOKEN_CAPS`, windowing, runtime glue). Change any of those → bump `RECIPE`, so the store rebuilds deliberately instead of mixing old and new vectors.
- Texts longer than their `TOKEN_CAPS` entry (currently 1024 for notes and note queries, 512 for code) are embedded in windows of that size and pooled token-weighted.
- A file's sketch is `title: <path> | text: <bare symbol names>`, no body (`src/embedder/sketch.ts`). **Vendored/minified code and data dumps are NEVER embedded** (`isVendorForEmbedding`, `src/indexer/vendor.ts`). Any new vector source must apply the same filter.

## Retrieval engine (`src/retrieve/`)

- `src/retrieve/index.ts` RANKS notes and files for any text; it never decides whether to show anything. Notes: cosine on vectors CENTRED on the mean of the active note vectors; BM25 only as the fallback and for notes not embedded yet (fusion was measured: no gain). Prompt mode embeds the prompt + the previous exchange.
- `src/retrieve/recall.ts` `decide()` is the per-prompt decision matrix (show / hint / silent) used by the recall hook. Details: `.claude/rules/hooks.md` → Recall.
- `src/embedder/rerank.ts`: weighted RRF of find's rank and the sketch cosine over find's top 25. Identifier-shaped queries get weight 0 (no measured gain).
- No similarity thresholds anywhere: scores only order. Gates built on score shape were all measured and closed; check the recall ledger before proposing another.
