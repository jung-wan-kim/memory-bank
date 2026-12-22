/**
 * The tokenizer of the embedding model, XLM-RoBERTa's: a text is cut into the pieces of a vocabulary of 250,000 whose
 * scores add up to the most. It gives the numbers transformers.js gives, oddities included, or new vectors would not
 * be comparable with the stored ones. transformers.js builds the vocabulary from JSON as a tree of objects, which
 * takes most of a second and 300 MB in every process; here it is a file of flat arrays that is read as it is.
 */

/** Token numbers the vocabulary file does not decide. */
const START = 0;
const END = 2;
const UNKNOWN = 3;
const SPECIAL: Record<string, number> = { '<s>': START, '<pad>': 1, '</s>': END, '<unk>': UNKNOWN, '<mask>': 250_001 };
const SPECIAL_IN_TEXT = new RegExp(`(${Object.keys(SPECIAL).join('|')})`);
const MAX_TOKENS = 512;

/** What stands for a space, and before every stretch of text. */
const SPACE = '\u2581';

/**
 * The pieces as a tree: a node is reached from the root by the characters of a piece. Nodes are numbered level by
 * level, so the children of node n are the nodes firstChild[n] to firstChild[n + 1] - 1, in the order of their characters.
 */
export interface Vocabulary {
  scores: Float64Array;
  firstChild: Uint32Array;
  /** The piece that ends at a node, or -1. */
  piece: Int32Array;
  character: Uint16Array;
}

/** The part of tokenizer.json the vocabulary is made of: [piece, score] by token number. */
export type PieceList = ReadonlyArray<readonly [string, number]>;

export function buildVocabulary(pieces: PieceList): Buffer {
  // By UTF-16 unit, as a text is looked up. transformers.js never finds a piece with a character of two units.
  const byText = new Map(pieces.map(([text], id) => [text, id]).filter(([text]) => !/^$|[\ud800-\udfff]/.test(text as string)) as Array<[string, number]>);
  const sorted = [...byText].sort(([a], [b]) => (a < b ? -1 : 1));
  const firstChild: number[] = [];
  const piece = [-1];
  const character = [0];
  // The pieces below each node of a level: sorted[from] to sorted[to - 1], which share their first `depth` characters.
  let level = [{ from: 0, to: sorted.length }];
  for (let depth = 0; level.length > 0; depth++) {
    const next: typeof level = [];
    for (const { from, to } of level) {
      firstChild.push(piece.length);
      for (let start = from, end; start < to; start = end) {
        const unit = sorted[start][0].charCodeAt(depth);
        for (end = start + 1; end < to && sorted[end][0].charCodeAt(depth) === unit;) end++;
        const isWhole = sorted[start][0].length === depth + 1;
        piece.push(isWhole ? sorted[start][1] : -1);
        character.push(unit);
        next.push({ from: isWhole ? start + 1 : start, to: end });
      }
    }
    level = next;
  }
  firstChild.push(piece.length);

  const scores = Float64Array.from(pieces, ([, score]) => score);
  scores[UNKNOWN] = scores.reduce((least, score) => Math.min(least, score)) - 10;
  const parts = [Uint32Array.of(pieces.length, piece.length), scores, Uint32Array.from(firstChild), Int32Array.from(piece), Uint16Array.from(character)];
  return Buffer.concat(parts.map((part) => new Uint8Array(part.buffer)));
}

/** The arrays of a vocabulary file, in place. */
export function readVocabulary({ buffer, byteOffset }: Buffer): Vocabulary {
  let at = byteOffset;
  const next = <T extends ArrayBufferView>(Type: new (buffer: ArrayBufferLike, at: number, length: number) => T, length: number): T => {
    const part = new Type(buffer, at, length);
    at += part.byteLength;
    return part;
  };
  const [pieces, nodes] = next(Uint32Array, 2);
  return { scores: next(Float64Array, pieces), firstChild: next(Uint32Array, nodes + 1), piece: next(Int32Array, nodes), character: next(Uint16Array, nodes) };
}

/** The node one character further, or 0. */
function childOf({ firstChild, character }: Vocabulary, node: number, unit: number): number {
  let low = firstChild[node];
  let high = firstChild[node + 1] - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (character[middle] === unit) return middle;
    if (character[middle] < unit) low = middle + 1;
    else high = middle - 1;
  }
  return 0;
}

/** The last piece of a way to cut the beginning of a text, and the way before it. */
interface Cut {
  score: number;
  piece: number;
  before: Cut | null;
}

/** Of equal ways the first: sums of the same scores in another order are not always equal, so none is left out early. */
function best(cuts: Cut[], score: number, piece: number): Cut {
  let chosen: Cut = { score: -Infinity, piece, before: null };
  for (const before of cuts) {
    if (before.score + score > chosen.score) chosen = { score: before.score + score, piece, before };
  }
  return chosen;
}

function cutIntoPieces(vocabulary: Vocabulary, text: string): number[] {
  /** By place in the text: every piece that can end there, each with the best way up to it. */
  const cuts: Cut[][] = Array.from({ length: text.length + 1 }, () => []);
  cuts[0].push({ score: 0, piece: START, before: null });
  for (let from = 0; from < text.length; from++) {
    let isKnown = false;
    let node = 0;
    for (let to = from + 1; to <= text.length; to++) {
      node = childOf(vocabulary, node, text.charCodeAt(to - 1));
      if (node === 0) break;
      const piece = vocabulary.piece[node];
      if (piece < 0) continue;
      cuts[to].push(best(cuts[from], vocabulary.scores[piece], piece));
      if (to === from + 1) isKnown = true;
    }
    if (!isKnown) cuts[from + 1].push(best(cuts[from], vocabulary.scores[UNKNOWN], UNKNOWN));
  }
  const pieces: number[] = [];
  for (let cut = best(cuts[text.length], 0, END).before; cut?.before; cut = cut.before) {
    if (cut.piece !== UNKNOWN || pieces.at(-1) !== UNKNOWN) pieces.push(cut.piece); // a stretch nobody knows is one token
  }
  return pieces.reverse();
}

/** Compatibility characters as plain ones, and every kind of space as one space. The full-width tilde stays as it is. */
function normalized(text: string): string {
  return text
    .replace(/[\u0001-\u0008\u000B\u000E-\u001F\u007F\u008F\u009F]/g, '')
    .replace(/[\t\n\f\r\u1680\u200B\u200C\u200E\u200F\u2028\u2029\u2581\uFEFF\uFFFD]/g, ' ')
    .split('\uFF5E').map((part) => part.normalize('NFKC')).join('\uFF5E')
    .replace(/ {2,}/g, ' ')
    .replaceAll(' ', SPACE);
}

/** The token numbers of a text. One that is too long is cut after the end mark is set, so it has none. */
export function tokenize(vocabulary: Vocabulary, text: string): number[] {
  const tokens = text.split(SPECIAL_IN_TEXT).flatMap((part) => {
    if (part in SPECIAL) return SPECIAL[part];
    const plain = normalized(part);
    return plain === '' ? [] : cutIntoPieces(vocabulary, plain.startsWith(SPACE) ? plain : SPACE + plain);
  });
  return [START, ...tokens, END].slice(0, MAX_TOKENS);
}
