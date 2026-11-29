/** Types for the session-facts.mjs exports the retrieval engine (src/retrieve/) uses. */
export interface ActiveNote { id: string; file: string; anchors: string[]; text: string }
export interface NoteWithVec extends ActiveNote { vec: Float32Array; fallback?: boolean }
export interface TranscriptEvent { ts: string; kind: 'compact' | 'shown' | 'opened' | 'file'; v?: string }
export interface Turn { ts: string; prompt: string; reply: string }
export function cleanBody(body: string): string;
export function readActiveNotes(root: string): ActiveNote[];
export function notesWithVectors(root: string, cacheDir?: string): { ready: NoteWithVec[]; missing: ActiveNote[]; stale: number };
export function parseTranscript(text: string, root: string, beforeTs?: string): { events: TranscriptEvent[]; turns: Turn[] };
export function rankNotes(qv: Float32Array, notes: NoteWithVec[]): { n: NoteWithVec; c: number; r: number }[];
export const notHuman: (s: string) => boolean;
export const cleanPrompt: (s: unknown) => string;
export function sessionFacts(tx: { events: TranscriptEvent[]; turns: Turn[] }, note: { id: string; file: string; anchors: string[] }, root: string, nowTs: string): { shown: number; opened: number; written: number; since: number; justComp: number; files: number };
export function parseCodexTranscript(text: string, root: string, beforeTs?: string): { events: TranscriptEvent[]; turns: Turn[] };
export function parseCursorTranscript(text: string, root: string, beforeTs?: string): { events: TranscriptEvent[]; turns: Turn[] };
export function parseHostTranscript(host: 'claude' | 'codex' | 'cursor', text: string, root: string, beforeTs?: string): { events: TranscriptEvent[]; turns: Turn[] };
export function cursorTimestamp(text: string): number | null;
export function readTranscriptFile(path: string): string;
