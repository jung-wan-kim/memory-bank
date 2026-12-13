import type Database from 'better-sqlite3';
interface Exchange {
    id: string;
    user_message: string;
    assistant_message: string;
}
export interface ExtractionInput {
    rows: Array<Exchange & {
        version: string;
    }>;
    /** Digests only. Do not put conversation text or model replies in extraction_log. */
    done: Set<string>;
    deferred: Set<string>;
    unchanged: boolean;
}
export declare function readExtractionInput(db: Database.Database, sessionId: string, withHistory: boolean): ExtractionInput;
export declare function encodeProgress(input: ExtractionInput): string;
export {};
