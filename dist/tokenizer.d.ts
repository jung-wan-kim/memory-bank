/**
 * The tokenizer of the embedding model, XLM-RoBERTa's: a text is cut into the pieces of a vocabulary of 250,000 whose
 * scores add up to the most. It gives the numbers transformers.js gives, oddities included, or new vectors would not
 * be comparable with the stored ones. transformers.js builds the vocabulary from JSON as a tree of objects, which
 * takes most of a second and 300 MB in every process; here it is a file of flat arrays that is read as it is.
 */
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
export declare function buildVocabulary(pieces: PieceList): Buffer;
/** The arrays of a vocabulary file, in place. */
export declare function readVocabulary({ buffer, byteOffset }: Buffer): Vocabulary;
/** The token numbers of a text. One that is too long is cut after the end mark is set, so it has none. */
export declare function tokenize(vocabulary: Vocabulary, text: string): number[];
