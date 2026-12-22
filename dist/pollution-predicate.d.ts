import type Database from 'better-sqlite3';
export interface PollutionFamilies {
    /** Sessions of the plugin's own prompts from before they had a folder of their own: they are among those of real projects. */
    legacyPrompts?: boolean;
    /** Agents that were only warmed up, and what another memory plugin observed: isNoiseExchange (noise.ts) as SQL. */
    warmup?: boolean;
    observer?: boolean;
}
/**
 * SQL for exchanges that indexing refuses today and that were indexed before it did. Always the sessions of the
 * plugin's own model calls, by their project as isExcludedProject (paths.ts) knows it; the others when asked for.
 */
export declare function buildPollutionWhere({ legacyPrompts, warmup, observer, alias, prefixes }?: PollutionFamilies & {
    alias?: string;
    prefixes?: readonly string[];
}): {
    where: string;
    params: Array<number | string>;
};
export declare function countPollution(db: Database.Database, ids: readonly string[]): {
    exchanges: number;
    toolCalls: number;
    vectors: number;
};
export declare function pollutedExchanges(db: Database.Database, families: PollutionFamilies): string[];
