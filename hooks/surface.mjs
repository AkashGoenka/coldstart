/**
 * surface.mjs — how the agent in THIS repo reaches coldstart, so hook text names the right thing.
 *
 * `coldstart init` asks CLI vs MCP and writes the flavored docs (coldstart.md / AGENTS.md / .mdc) — but hooks write
 * text at RUNTIME too (nudges, the preguard, the recall hint/header), and before this they always said
 * `coldstart kb search "…"` even to an agent wired for MCP tools. init now also records the choice in
 * `.coldstart/surface.json` ({"experience":"cli"|"mcp"}); hooks read it here. Same model as gh vs GitHub's MCP
 * server: each surface keeps its own names, nothing is aliased. No file (a repo wired before this, or never wired)
 * → "cli", the wording every repo had before. The file, not the MCP config, is the signal: re-running init as CLI
 * leaves an earlier .mcp.json entry in place. Not a hook-command flag either: a changed Codex hook command makes the
 * user re-trust every hook.
 *
 * Every phrase is a complete inline-code mention, so callers just interpolate it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SURFACE_FILE = join(".coldstart", "surface.json");

/** "cli" | "mcp" for the repo at `root`. Never throws. Uncached on purpose: one tiny read per hook call, and a
 *  re-run `init` takes effect on the very next prompt even in a long-lived process. */
export function readSurface(root) {
  if (!root) return "cli";
  try { if (JSON.parse(readFileSync(join(root, SURFACE_FILE), "utf8"))?.experience === "mcp") return "mcp"; } catch { /* none */ }
  return "cli";
}

const CLI = {
  find: (arg) => `\`coldstart find${arg ? ` ${arg}` : ""}\``,
  gs: (file, symbol) => `\`coldstart gs ${file}${symbol ? ` --symbol ${symbol}` : ""}\``,
  kbSearch: (q) => `\`coldstart kb search "${q}"\``,
  kbLookup: (p) => `\`coldstart kb lookup ${p}\``,
  kbWrite: () => "`coldstart kb write`",
};
const MCP = {
  find: (arg) => `the \`find\` tool${arg ? ` (\`query: "${arg}"\`)` : ""}`,
  gs: (file, symbol) => `the \`gs\` tool (\`file_path: "${file}"${symbol ? `, symbol: "${symbol}"` : ""}\`)`,
  kbSearch: (q) => `the \`kb_search\` tool (\`query: "${q}"\`)`,
  kbLookup: (p) => `the \`kb_lookup\` tool (\`path: "${p}"\`)`,
  kbWrite: () => "the `kb_write` tool",
};

/** Phrases for a surface ("cli" | "mcp"). */
export const phrasesFor = (surface) => (surface === "mcp" ? MCP : CLI);
/** Phrases for the repo at `root`. */
export const phrases = (root) => phrasesFor(readSurface(root));
