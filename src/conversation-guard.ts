import { SUMMARIZER_CONTEXT_MARKER } from './constants.js';
import { parseConversation } from './parser.js';
import type { LinePosition } from './archive-lines.js';
import { createArchiveReadStream } from './archive-io.js';
import { ConversationExchange } from './types.js';

/**
 * Text that opts a conversation out of the index: a session whose USER message
 * carries one of these is never indexed or summarized (the summarizer's own
 * sessions, and sessions that ask not to be remembered).
 */
export const EXCLUSION_MARKERS: readonly string[] = [
  '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>',
  'Only use NO_INSIGHTS_FOUND',
  SUMMARIZER_CONTEXT_MARKER,
];

export function hasExclusionMarker(text: string): boolean {
  return EXCLUSION_MARKERS.some(marker => text.includes(marker));
}

/**
 * The longest run of letters, digits, spaces and underscores of each marker: no JSON writer escapes those, so a
 * file that carries a marker holds them byte for byte.
 */
const MARKER_WORDS = EXCLUSION_MARKERS.map((marker) =>
  Buffer.from(marker.split(/[^A-Za-z0-9_ ]+/).reduce((longest, run) => (run.length > longest.length ? run : longest), '')));

/**
 * Whether a conversation file has to be parsed to know that no user message carries an exclusion marker. False
 * is certain (the words are nowhere in the file) and costs a look at the bytes; true still has to be judged by
 * parseGuarded(): the words may be in a tool's output. Rejects when the file cannot be read to its end.
 */
export async function mayCarryExclusionMarker(filePath: string): Promise<boolean> {
  const overlap = Math.max(...MARKER_WORDS.map((words) => words.length)) - 1;
  let end: Buffer = Buffer.alloc(0);
  for await (const chunk of createArchiveReadStream(filePath) as AsyncIterable<Buffer>) {
    const seam = Buffer.concat([end, chunk.subarray(0, overlap)]);
    if (MARKER_WORDS.some((words) => chunk.includes(words) || seam.includes(words))) return true;
    end = chunk.length >= overlap ? chunk.subarray(chunk.length - overlap) : Buffer.concat([end, chunk]).subarray(-overlap);
  }
  return false;
}

export interface GuardedConversation {
  exchanges: ConversationExchange[];
  /** A user message carries an exclusion marker — do not index, do not summarize. */
  excluded: boolean;
  /** Where the last turn begins, answered or not (absent: no turn at all). */
  lastTurn?: LinePosition;
}

/**
 * Parse a conversation and judge the exclusion markers in the same pass.
 *
 * Only the text of user messages counts. The check used to read the whole file
 * into one string and search that, which had two failures (measured
 * 2026-11-10): a file over ~512MB threw ERR_STRING_TOO_LONG, the error was
 * swallowed as "no marker", and the conversation was indexed unchecked; and a
 * session that merely READ a file containing a marker (tool output) was dropped
 * whole — 7 real sessions, 324 exchanges, on one index.
 *
 * A file that cannot be read to the end REJECTS: "could not judge" is never
 * "not excluded". Callers must leave such a file unindexed for this run and
 * report the error.
 *
 * `from`: begin at that line - only when what is before it was parsed and
 * judged already (archive-progress.ts).
 */
export async function parseGuarded(
  filePath: string,
  project: string,
  archivePath: string,
  from?: LinePosition,
): Promise<GuardedConversation> {
  let excluded = false;
  let lastTurn: LinePosition | undefined;
  const exchanges = await parseConversation(filePath, project, archivePath, {
    userText: (text) => {
      if (!excluded && hasExclusionMarker(text)) excluded = true;
    },
    turnStart: (position) => {
      lastTurn = position;
    },
  }, from);
  return { exchanges, excluded, lastTurn };
}
