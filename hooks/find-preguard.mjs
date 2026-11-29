#!/usr/bin/env node
/**
 * find-preguard.mjs — PreToolUse entry. DENIES an exact `coldstart find` re-run.
 * Wire as: node <abs>/find-preguard.mjs   (matcher: Bash, PreToolUse)
 *
 * Top-level imports stay node:-builtin-only (via run-hook); the real handler is
 * dynamic-imported inside the thunk so its parse-time errors are caught + fail-open.
 */
// MUST stay the first import: it only covers regexes created after it.
import "./regex-engine.mjs";
import { runHook } from "./run-hook.mjs";

await runHook(async (input) => {
  // Cursor also runs .claude/settings.json hooks; when its own cursor-find-preguard.mjs is wired, that one answers (host-guard.mjs)
  const { yieldToCursor } = await import("./host-guard.mjs");
  if (yieldToCursor(input, "cursor-find-preguard.mjs")) return null;
  const { default: handle } = await import("./preguard-handler.mjs");
  return handle(input);
});
