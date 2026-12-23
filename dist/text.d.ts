export declare const messageOf: (error: unknown) => string;
/** Every run of white space is one space. */
export declare const oneLine: (text: string) => string;
/** The first `max` characters, without half of a surrogate pair at the end: strict JSON readers refuse one. */
export declare function head(text: string, max: number): string;
/**
 * A text as the database keeps it: half of a character is U+FFFD. Its driver writes the same from Node 24 on. Before, it
 * wrote bytes that are read as another text.
 */
export declare const asStored: (text: string) => string;
/** At most `max` characters; the last one is "…" when something is left out. */
export declare const clip: (text: string, max: number) => string;
/** Two sentences are the same sentence when this is the same: case, white space and the Unicode form do not count. */
export declare const sentenceKey: (sentence: string) => string;
