import type { Fact } from './types.js';
/** How a fact is shown where many are listed for a model. The hooks load this first thing, so it loads nothing large. */
/** Facts have 140 characters on average and nine of ten have at most 207; search_facts shows them whole. */
export declare const FACT_CHAR_CAP = 160;
export declare const truncateFact: (text: string) => string;
/** Facts that are shown as the same sentence have the same key: it is stored under several ids, and is to be shown once. */
export declare const factTextKey: ({ fact }: Pick<Fact, "fact">) => string;
/** The day a sentence was said, or the first and the last that it can have been: a row keeps its age when its sentence changes. */
export declare function saidOn({ statement_window, content_at, created_at }: Pick<Fact, 'statement_window' | 'content_at' | 'created_at'>): string;
