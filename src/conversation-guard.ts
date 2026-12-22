import type { LinePosition } from './archive-lines.js';
import { parseConversation } from './parser.js';
import type { ConversationExchange } from './types.js';

/** What every prompt of the summarizer begins with: a conversation that has it is one of the summarizer's own. */
export const SUMMARIZER_CONTEXT_MARKER =
  'Context: This summary will be shown in a list to help users and Claude choose which conversations are relevant';

/** A conversation is neither indexed nor summarized when a message of the user holds one of these. */
export const EXCLUSION_MARKERS: readonly string[] = [
  '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>',
  'Only use NO_INSIGHTS_FOUND',
  SUMMARIZER_CONTEXT_MARKER,
];
export const hasExclusionMarker = (text: string): boolean => EXCLUSION_MARKERS.some((marker) => text.includes(marker));

export interface GuardedConversation {
  exchanges: ConversationExchange[];
  /** A user message holds an exclusion marker. */
  excluded: boolean;
  /** Where the last turn begins, answered or not (absent: there is none). */
  lastTurn?: LinePosition;
}

/**
 * Parse a conversation and look for the markers in the same pass. Only what the user wrote counts: a session that read
 * a file with a marker in it is not excluded. A file that cannot be read to its end rejects, because not having seen a
 * marker is not the same as there being none. `from`: what is before that place was judged already (archive-progress.ts).
 */
export async function parseGuarded(filePath: string, project: string, archivePath: string, from?: LinePosition): Promise<GuardedConversation> {
  let excluded = false;
  let lastTurn: LinePosition | undefined;
  const exchanges = await parseConversation(filePath, project, archivePath, {
    userText: (text) => { excluded ||= hasExclusionMarker(text); },
    turnStart: (position) => { lastTurn = position; },
  }, from);
  return { exchanges, excluded, lastTurn };
}
