/** Types for hooks/surface.mjs (imported by src/retrieve/recall.ts and src/init.ts). */
export type Surface = 'cli' | 'mcp';
export const SURFACE_FILE: string;
export function readSurface(root: string | undefined): Surface;
export interface Phrases {
  find(arg?: string): string;
  gs(file: string, symbol?: string): string;
  kbSearch(q: string): string;
  kbLookup(path: string): string;
  kbWrite(): string;
}
export function phrasesFor(surface: Surface): Phrases;
export function phrases(root: string | undefined): Phrases;
