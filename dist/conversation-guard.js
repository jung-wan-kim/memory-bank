import { parseConversation } from './parser.js';
/** What every prompt of the summarizer begins with: a conversation that has it is one of the summarizer's own. */
export const SUMMARIZER_CONTEXT_MARKER = 'Context: This summary will be shown in a list to help users and Claude choose which conversations are relevant';
/** A conversation is neither indexed nor summarized when a message of the user holds one of these. */
export const EXCLUSION_MARKERS = [
    '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>',
    'Only use NO_INSIGHTS_FOUND',
    SUMMARIZER_CONTEXT_MARKER,
];
export const hasExclusionMarker = (text) => EXCLUSION_MARKERS.some((marker) => text.includes(marker));
/**
 * Parse a conversation and look for the markers in the same pass. Only what the user wrote counts: a session that read
 * a file with a marker in it is not excluded. A file that cannot be read to its end rejects, because not having seen a
 * marker is not the same as there being none. `from`: what is before that place was judged already (archive-progress.ts).
 */
export async function parseGuarded(filePath, project, archivePath, from) {
    let excluded = false;
    let lastTurn;
    const exchanges = await parseConversation(filePath, project, archivePath, {
        userText: (text) => { excluded ||= hasExclusionMarker(text); },
        turnStart: (position) => { lastTurn = position; },
    }, from);
    return { exchanges, excluded, lastTurn };
}
