/**
 * Stand-in for src/embeddings.ts: vi.mock('../src/embeddings.js', () => import('./kit/embeddings.js')).
 *
 * Every word is a direction of its own and a text is the sum of its words, so texts that share words are near and
 * the vector of a text is always the same. Every pair has the similarity the model gives unrelated texts at least.
 */
import { createHash } from 'node:crypto';
import { EMBEDDING_MODEL, EMBEDDING_VERSION } from '../../src/embedding-version.js';

export { EMBEDDING_MODEL, EMBEDDING_VERSION };
const DIMENSIONS = 384;
/** Texts embedded so far, in order. */
export const embedded: string[] = [];
/** Vectors for given texts, instead of the ones their words make. */
export const placed = new Map<string, number[]>();
/** Called before each embedding: to fail, or to do something while it is awaited. */
export const during: { embedding?: (text: string) => void | Promise<void> } = {};

export function unit(v: number[]): number[] {
  const length = Math.hypot(...v);
  return v.map((x) => x / length);
}
function direction(word: string): number[] {
  const bytes = [0, 1, 2, 3, 4, 5].flatMap((i) => [...createHash('sha512').update(`${i}${word}`).digest()]);
  return unit(bytes.slice(0, DIMENSIONS).map((b) => b - 127.5));
}
const common = direction('');
export function vectorOf(text: string): number[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const own = words.map(direction).reduce((sum, d) => sum.map((x, i) => x + d[i]), new Array<number>(DIMENSIONS).fill(0));
  const scale = words.length > 0 ? Math.hypot(...own) : 1;
  return unit(common.map((x, i) => 2 * x + own[i] / scale));
}

export async function initEmbeddings(): Promise<void> {}
export const embeddingsReady = (): boolean => true;
export async function generateEmbedding(text: string, _mode?: 'query' | 'passage'): Promise<number[]> {
  await during.embedding?.(text);
  embedded.push(text);
  return placed.get(text) ?? vectorOf(text);
}
export const generateExchangeEmbedding = (user: string, assistant: string, tools: string[] = []): Promise<number[]> =>
  generateEmbedding(`User: ${user}\n\nAssistant: ${assistant}${tools.length > 0 ? `\n\nTools: ${tools.join(', ')}` : ''}`);
export const BACKGROUND_PROBES = ['the weather is nice today'];
export async function queryBaseline(query: number[]): Promise<number> {
  return Math.max(...BACKGROUND_PROBES.map((probe) => vectorOf(probe).reduce((dot, x, i) => dot + x * query[i], 0)));
}
