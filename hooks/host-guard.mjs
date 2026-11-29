/**
 * host-guard.mjs — Cursor runs a repo's Claude Code hooks (`.claude/settings.json`) AS WELL AS its own
 * (`.cursor/hooks.json`). A repo wired for both therefore ran every coldstart hook twice per Cursor event: two recall
 * pages per prompt racing on one seen file, two capture TICKs on one trigger state (the Claude one blind, since its
 * evidence parser finds nothing in a Cursor transcript), two find nudges. Seen live 2026-11-29 ("coldstart copy 2":
 * kb-recall.mjs logged host claude 87 ms after cursor-kb-recall.mjs; kb-elicit TICKed files=0 next to the Cursor
 * TICK's files=1).
 *
 * The rule: a Claude entry point YIELDS when the payload is Cursor's AND the Cursor twin of that same hook is wired
 * (project or user `.cursor/hooks.json`). A repo wired for Claude only keeps its Claude hooks under Cursor — that is
 * the only recall it has. recall-compact.mjs is the same script on every host (a double reset is idempotent), so it
 * needs no guard.
 *
 * Builtins only, fail-open: any error → false (the hook runs, as before).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

/** Fields only Cursor's hook payload carries (Claude sends session_id / cwd / transcript_path, never these). */
const CURSOR_ONLY = ["cursor_version", "workspace_roots", "conversation_id", "generation_id"];

export const isCursorInput = (input) =>
  !!input && typeof input === "object" && CURSOR_ONLY.some((k) => input[k] !== undefined);

/** Is `twin` (e.g. "cursor-kb-recall.mjs") a command in the project's or the user's Cursor hooks.json? */
export function cursorTwinWired(input, twin, home = homedir()) {
  const roots = [input?.cwd, ...(Array.isArray(input?.workspace_roots) ? input.workspace_roots : [])]
    .filter((r) => typeof r === "string" && r);
  const files = [...new Set(roots)].map((r) => join(r, ".cursor", "hooks.json"));
  files.push(join(home, ".cursor", "hooks.json"));
  for (const f of files) {
    try { if (readFileSync(f, "utf8").includes(twin)) return true; } catch { /* not there */ }
  }
  return false;
}

/** True → this Claude entry point must do nothing: Cursor is running `twin` for this same event. */
export function yieldToCursor(input, twin, home) {
  try { return isCursorInput(input) && cursorTwinWired(input, twin, home); } catch { return false; }
}
