export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Every run of white space is one space. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The first `max` characters, without half of a surrogate pair at the end: strict JSON readers refuse one. */
export function head(text: string, max: number): string {
  const cut = text.slice(0, max);
  return cut.length < text.length && /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * A text as the database keeps it: half of a character is U+FFFD. Its driver writes the same from Node 24 on. Before, it
 * wrote bytes that are read as another text.
 */
export const asStored = (text: string): string => text.replace(/\p{Surrogate}/gu, '\uFFFD');

/** At most `max` characters; the last one is "…" when something is left out. */
export const clip = (text: string, max: number): string => (text.length <= max ? text : `${head(text, max - 1)}…`);

/** Two sentences are the same sentence when this is the same: case, white space and the Unicode form do not count. */
export const sentenceKey = (sentence: string): string => oneLine(sentence.normalize('NFC')).toLowerCase();
