import { EMBEDDING_MODEL, EMBEDDING_VERSION } from './embedding-version.js';
export { EMBEDDING_MODEL, EMBEDDING_VERSION };
export type EmbeddingMode = 'query' | 'passage';
export declare const initEmbeddings: () => Promise<void>;
export declare const embeddingsReady: () => boolean;
/** The vector of a stored text ('passage') or of what someone looks for ('query'): the e5 models tell the two apart by a word in front. */
export declare function generateEmbedding(text: string, mode?: EmbeddingMode): Promise<number[]>;
export declare const generateExchangeEmbedding: (userMessage: string, assistantMessage: string, toolNames?: string[]) => Promise<number[]>;
/**
 * Texts about nothing in particular. This model finds any two texts 0.72 to 0.9 alike, so no fixed limit tells what is
 * relevant; what is nearer to a query than each of these by a margin is.
 */
export declare const BACKGROUND_PROBES: string[];
/** The similarity of a query to the probe that is nearest to it. */
export declare function queryBaseline(queryEmbedding: number[]): Promise<number>;
