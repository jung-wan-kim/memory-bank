import { RelationRefusedError } from './ontology-db.js';
/** The confirmations of a fact put it ahead in the block a session starts with, so a line cannot claim just any number. */
export declare const MAX_IMPORTED_CONSOLIDATED_COUNT = 100;
/** Why a relation was not taken over: what happened to one of its facts, or that it contradicts what is here. */
export type SkippedRelationReason = 'endpoint-refused' | 'endpoint-failed' | 'endpoint-duplicate' | 'endpoint-missing' | 'endpoint-reworded' | RelationRefusedError['reason'];
/** What became of the lines. Every line that says something is counted once, unless its row is here already. */
declare const nothing: () => {
    newFacts: number;
    newDomains: number;
    newCategories: number;
    newRelations: number;
    /** Facts here whose sentence was changed later, where the files come from. */
    rewordedFacts: number;
    /** Lines that are no row at all: torn ones, or with a value no row can have. */
    malformedLines: number;
    malformedLinesByFile: Record<string, number>;
    /** Refused by the rules the export has too, and categories of a refused domain. */
    rejectedJunk: number;
    rejectedSecrets: number;
    rejectedSecretReasons: Record<string, number>;
    rejectedInstructionLike: number;
    rejectedInstructionLikeSamples: string[];
    /** The same sentence is here under another id. */
    duplicateFacts: number;
    /** Switched off here and not said again since, but active in the files. */
    inactiveHere: number;
    /** Could not be embedded or written; the next import tries again. */
    failedFacts: number;
    failedFactErrors: string[];
    skippedRelations: number;
    skippedRelationReasons: Partial<Record<SkippedRelationReason, number>>;
    /** Of the new facts: those stored with another category name, another count, or without the category the line names. */
    foldedCategories: number;
    clampedCounts: number;
    detachedCategoryRefs: number;
    filesNotMatchingMeta: string[];
};
export type SyncImport = ReturnType<typeof nothing>;
/**
 * Take over what another device put into sync/: facts whose sentence is not here, later wordings of those that are,
 * and the ontology around them. The files are not trusted, and doing it twice changes nothing.
 */
export declare function importFromSync(): Promise<SyncImport>;
export {};
