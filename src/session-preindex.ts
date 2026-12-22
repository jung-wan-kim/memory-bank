import path from 'node:path';
import { SESSION_ID } from './session-exclusion.js';
import { conversationSources, syncConversations } from './sync.js';
import { messageOf } from './text.js';

export { EXCLUSION_MARKERS as INDEX_EXCLUSION_MARKERS } from './conversation-guard.js';

export type PreindexResult =
  | { status: 'indexed' | 'no_transcript' | 'excluded_marker' | 'invalid_session_id' }
  | { status: 'failed'; error: string };

/**
 * Index the transcript of a session that has just ended. Facts are taken from the index, and the next sync comes with
 * the next session: without this they would be taken before the session is in it. That a session is excluded is only
 * said, for the worker that asks writes it down in its own way. Never throws.
 */
export async function preindexSession(sessionId: string): Promise<PreindexResult> {
  // A file is found by a part of its name: less than a whole id could find another session.
  if (!SESSION_ID.test(sessionId)) return { status: 'invalid_session_id' };
  try {
    const { files, excluded, errors } = await syncConversations(conversationSources(), { sessionId, readOnly: true });
    if (excluded.length > 0) return { status: 'excluded_marker' };
    const failure = errors.find(({ file }) => path.basename(file).includes(sessionId)) ?? (files.length === 0 ? errors[0] : undefined);
    if (failure) return { status: 'failed', error: failure.error };
    return { status: files.length > 0 ? 'indexed' : 'no_transcript' };
  } catch (error) {
    return { status: 'failed', error: messageOf(error) };
  }
}
