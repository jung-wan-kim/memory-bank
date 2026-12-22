import { isUnspaced, passageWords } from './passages.js';

/**
 * Finding the terms of a query in a text as the passage index cut them out of it (passages.ts) and as its tokenizer
 * folded them. The text is read once from left to right and no other text is made of it: judging the turns a search
 * proposes means going through hundreds of thousands of characters.
 *
 * Every UTF-16 code unit has a kind and a unit it is compared as, worked out the first time it is met.
 */

/** Where a word ends for the tokenizer of the index: also at these, which JavaScript takes for letters. */
export const WORD_BREAK = /(?:[^\p{L}\p{N}]|[\u19B0-\u19C0\u19C8\u19C9\u1CF2\u1CF3])+/u;
/** Letters of one kind that stand together are one word. */
const SPACED = 1, UNSPACED = 2;
const kinds = new Uint8Array(0x10000);
const folds = new Uint16Array(0x10000); // 0: not met yet
/** The fold of a unit that cannot be judged by itself (half of a pair, an accent of its own); no letter has this code. */
const UNUSUAL = 2;
/** Letters the index keeps although they have an upper case: its tables are those of Unicode 6.1. */
const NOT_FOLDED = /[\u0131\u1C80-\u1C88]/;
/** What can become one letter with its neighbours: accents and the parts of a Hangul syllable, not the emoji selectors. */
const COMBINING = /[\u1100-\u11FF\uA960-\uA97F\uD7B0-\uD7FF]|(?![\uFE00-\uFE0F])\p{M}/u;

/** Fold as the index does: lower case, without the accent of a Latin letter ("é" is "e"). */
function learn(unit: number): number {
  const char = String.fromCharCode(unit).normalize('NFC').toLowerCase();
  if (!WORD_BREAK.test(char)) kinds[unit] = isUnspaced(char) ? UNSPACED : SPACED;
  if (/^\p{Cs}/u.test(char) || char.length > 1 || COMBINING.test(char)) return folds[unit] = UNUSUAL;
  const [letter, accent, more] = char.normalize('NFD');
  const bare = accent && !more && /[a-z\u017F]/.test(letter) ? letter : char;
  const folded = bare.toUpperCase().toLowerCase();
  return folds[unit] = (folded.length === 1 && !NOT_FOLDED.test(char) ? folded : bare).charCodeAt(0) || 1;
}

function foldAt(text: string, at: number): number {
  const unit = text.charCodeAt(at);
  const fold = folds[unit] || learn(unit);
  return fold === UNUSUAL ? unit : fold;
}

const foldUnits = (text: string): number[] => Array.from({ length: text.length }, (_, at) => foldAt(text, at));

/** A term as the index holds it. */
export const foldTerm = (term: string): string => String.fromCharCode(...foldUnits(term));

interface Needle {
  /** The term it is, and the words that begin with it, by their places. */
  term: number;
  words: number[];
  units: number[];
  /** The kind of letter that may not stand next to it; 0 for a piece of an unspaced run, which is found anywhere. */
  apart: number;
}

/** Terms to look for, and the words of the query, each under the term it begins with. */
export interface Needles {
  /** The terms that begin with the same unit together. The first list is empty: that of a unit no term begins with. */
  lists: Needle[][];
  /** The list of a unit as the index folds it, and as it stands in a text: the one table a scan looks at, filled as units are met. */
  begins: Map<number, number>;
  listOf: Uint8Array;
  terms: number;
  words: number[][];
}
const NOT_MET = 255;
const LOOK_CLOSER = 254;

export function needlesOf(terms: readonly string[], words: ReadonlyArray<{ text: string; term: number }> = []): Needles {
  const lists: Needle[][] = [[]];
  const begins = new Map<number, number>();
  terms.forEach((text, term) => {
    const units = foldUnits(text);
    const list = begins.get(units[0]) ?? lists.push([]) - 1;
    begins.set(units[0], list);
    const isPiece = isUnspaced(text) && text.length > 1;
    const spacing = isUnspaced(text) ? UNSPACED : SPACED;
    lists[list].push({ term, units, apart: isPiece ? 0 : spacing, words: words.flatMap((word, w) => (word.term === term ? [w] : [])) });
  });
  return { lists, begins, listOf: new Uint8Array(0x10000).fill(NOT_MET), terms: terms.length, words: words.map(({ text }) => foldUnits(text)) };
}

/** What a stretch of text has: how often each term, and the longest part of each word. */
export interface Held {
  counts: number[];
  shares: number[];
}

/** How many of `units` text[at, to) begins with. */
function sameUnits(text: string, at: number, to: number, units: readonly number[]): number {
  let n = 0;
  while (n < units.length && at + n < to && foldAt(text, at + n) === units[n]) n++;
  return n;
}

/** A letter, a digit or an accent: what an unusual unit has to begin for a text to be cut into words first. */
const LETTER = /^[\p{L}\p{N}\p{M}]/u;

/**
 * What text[from, to) has of the needles, or undefined when it has none. A Korean word counts by the part of it that
 * is there: Korean changes the end of a word, not its start. `cut`: the text is words with a space between them.
 */
export function heldIn(wanted: Needles, text: string, from: number, to: number, cut = false): Held | undefined {
  const { lists, begins, listOf, terms, words } = wanted;
  /** Whether the unit at a place belongs to the word of a letter of this kind beside it. */
  const goesOn = (at: number, kind: number): boolean => at >= from && at < to && foldAt(text, at) > 0
    && (cut ? text[at] !== ' ' : (kinds[text.charCodeAt(at)] & kind) !== 0);
  let held: Held | undefined;
  for (let at = from; at < to; at++) {
    const unit = text.charCodeAt(at);
    let list = listOf[unit];
    if (list === 0) continue;
    if (list >= LOOK_CLOSER) {
      const fold = folds[unit] || learn(unit);
      const isUnusual = fold === UNUSUAL;
      if (isUnusual && !cut && LETTER.test(text.slice(at, at + 2))) {
        const plain = passageWords(text.slice(from, to)).join(' ');
        return heldIn(wanted, plain, 0, plain.length, true);
      }
      list = isUnusual && !cut ? 0 : begins.get(isUnusual ? unit : fold) ?? 0; // 0 for an emoji
      listOf[unit] = isUnusual ? LOOK_CLOSER : list;
      if (list === 0) continue;
    }
    const beside = at + 1 < to ? foldAt(text, at + 1) : 0;
    for (const { term, units, apart, words: begun } of lists[list]) {
      if ((units.length > 1 && units[1] !== beside) || sameUnits(text, at, to, units) < units.length) continue;
      if (apart > 0 && (goesOn(at - 1, apart) || goesOn(at + units.length, apart))) continue;
      held ??= { counts: new Array<number>(terms).fill(0), shares: words.map(() => 0) };
      held.counts[term]++;
      for (const w of begun) held.shares[w] = Math.max(held.shares[w], sameUnits(text, at, to, words[w]) / words[w].length);
    }
  }
  return held;
}
