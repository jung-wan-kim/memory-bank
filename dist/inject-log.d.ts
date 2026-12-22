type Label = 'project' | 'client' | 'entrypoint' | 'req_id' | 'session_key' | 'plugin_version' | 'source' | 'reason' | 'fallback_reason' | 'error';
type Amount = 'prompt_len' | 'query_len' | 'candidates' | 'injected' | 'deduped' | 'text_deduped' | 'from_vec' | 'from_rel' | 'chars' | 'ledger_cleared' | 'embed_ms' | 'search_ms' | 'related_ms' | 'repeat_ms' | 'duration_ms';
/**
 * A line of <index>/logs/inject-context.jsonl. Every run of a hook that puts something into a session leaves one,
 * whatever came of it: from outside, a hook that fails looks like one that has nothing to say.
 */
export interface InjectLogEntry extends Partial<Record<Label, string>>, Partial<Record<Amount, number>> {
    /** 'deduped': all that was found is known to the session. 'ledger-reset': its ledger was emptied after a compaction. */
    status: 'injected' | 'no-match' | 'deduped' | 'skipped' | 'error' | 'ledger-reset';
    /** 'client': not worth a search. 'fallback': computed without the daemon, `fallback_reason` says why. */
    via?: 'daemon' | 'fallback' | 'client' | 'session-start';
    client_impl?: 'native' | 'node';
    has_session?: boolean;
    /** There may be nearer facts than the ones that were looked at. */
    search_truncated?: boolean;
    /** How far each candidate is above the baseline, nearest first. */
    top_margins?: number[];
    /** What was near enough, before the ledger was asked, and what the block held. */
    gated_ids?: string[];
    injected_ids?: string[];
}
export declare const shortId: (id: string) => string;
/** Tells the lines of one session from another's without naming it. */
export declare const sessionKey: (sessionId: unknown) => string | undefined;
export declare const pluginVersion: () => string | undefined;
export declare const getInjectLogPath: () => string;
/** Add a line; a full log becomes `.old` first. Never throws: the log must not cost a prompt its block. */
export declare function appendInjectLog(entry: InjectLogEntry): void;
export {};
