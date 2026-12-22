import type { Fact } from './types.js';
export declare const loadLedger: (sessionId: string | null | undefined) => Set<string>;
/** Tells how the session knows a fact as it is worded now: from a line of its own, from another fact's, or not. */
export declare function knownTo(sessionId: string | null | undefined): (fact: Fact, sentenceKey: string) => 'fact' | 'sentence' | null;
/** Note what a delivered block showed. The ledger is not read for that, so what the caller has read is not used. */
export declare function appendLedger(sessionId: string | null | undefined, _read: Set<string>, keys: string[]): void;
/**
 * Forget what a session was shown: a compaction took it out of the conversation. Returns how many keys there were,
 * null without a usable session id. Throws when the file stays: those facts would not be shown again.
 */
export declare function resetLedger(sessionId: string | null | undefined): number | null;
