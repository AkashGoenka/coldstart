/** Types for the recall-gate.mjs exports the retrieval engine (src/retrieve/) reuses. */
export interface ActiveNote { id: string; file: string; anchors: string[]; text: string }
export interface NoteWithVec extends ActiveNote { vec: Float32Array }
export interface TranscriptEvent { ts: string; kind: 'compact' | 'shown' | 'opened' | 'file'; v?: string }
export interface Turn { ts: string; prompt: string; reply: string }
export const PARAMS: Record<string, unknown> & { cutoffP: number };
export function cleanBody(body: string): string;
export function readActiveNotes(root: string): ActiveNote[];
export function notesWithVectors(root: string, cacheDir?: string): { ready: NoteWithVec[]; missing: ActiveNote[] };
export function parseTranscript(text: string, root: string, beforeTs?: string): { events: TranscriptEvent[]; turns: Turn[] };
export function buildQuery(prompt: string, turns: Turn[]): string;
export function rankNotes(qv: Float32Array, notes: NoteWithVec[]): { n: NoteWithVec; c: number; r: number }[];
export const notHuman: (s: string) => boolean;
export const cleanPrompt: (s: unknown) => string;
export function runGate(o: { root: string; prompt: string; transcriptPath?: string; nowTs?: string; log?: (m: string) => void }): Promise<Record<string, unknown>>;
