import fs from 'node:fs';
import path from 'node:path';
import { env as library, pipeline, type FeatureExtractionPipeline } from '@xenova/transformers';
import ort from 'onnxruntime-node';
import { EMBEDDED_CHARS, EMBEDDING_MODEL, EMBEDDING_VERSION, exchangeText } from './embedding-version.js';

export { EMBEDDING_MODEL, EMBEDDING_VERSION };
export type EmbeddingMode = 'query' | 'passage';

/**
 * One thread. The runtime starts one for every core, which spend four to nine times the processor time of one on texts
 * this short, waiting for each other. The pipeline below hands over the bytes of the model, and with bytes this version
 * of the runtime ignores all options; so it gets the file they were read from.
 */
const createSession = ort.InferenceSession.create.bind(ort.InferenceSession) as (model: string | Buffer, options: object) => Promise<ort.InferenceSession>;
ort.InferenceSession.create = ((model: Buffer) => {
  const file = path.join(library.cacheDir, EMBEDDING_MODEL, 'onnx', 'model_quantized.onnx');
  const isThere = fs.statSync(file, { throwIfNoEntry: false })?.size === model.byteLength; // not when the folder cannot be written to
  return createSession(isThere ? file : model, { executionProviders: ['cpu'], intraOpNumThreads: 1, interOpNumThreads: 1 });
}) as typeof ort.InferenceSession.create;

/** `make` at the first call; whoever calls meanwhile or later gets the same result, and a failure is tried again. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => made ??= make().catch((error) => {
    made = undefined;
    throw error;
  });
}

let ready = false;
const model = once(async (): Promise<FeatureExtractionPipeline> => {
  // To stderr: what a hook prints on stdout goes into the session.
  console.error(`Loading embedding model ${EMBEDDING_MODEL} (first run may take time)...`);
  const loaded = await pipeline('feature-extraction', EMBEDDING_MODEL);
  console.error('Embedding model loaded');
  ready = true;
  return loaded;
});

export const initEmbeddings = async (): Promise<void> => { await model(); };
export const embeddingsReady = (): boolean => ready;
/** Vectors of the last queries: a search asks for the same one twice. */
const QUERIES_KEPT = 32; // configurable-ok
const queries = new Map<string, number[]>();

/** The vector of a stored text or of what someone looks for: the e5 models tell the two apart by a word in front. */
export async function generateEmbedding(text: string, mode: EmbeddingMode = 'passage'): Promise<number[]> {
  const known = mode === 'query' ? queries.get(text) : undefined;
  const embedding = known ?? await embed(EMBEDDING_MODEL.toLowerCase().includes('e5') ? `${mode}: ` : '', text);
  if (mode === 'query') {
    queries.delete(text);
    queries.set(text, embedding);
    if (queries.size > QUERIES_KEPT) queries.delete(queries.keys().next().value as string);
  }
  return embedding.slice();
}
async function embed(prefix: string, text: string): Promise<number[]> {
  const output = await (await model())(prefix + text.slice(0, EMBEDDED_CHARS), { pooling: 'mean', normalize: true });
  return Array.from(output.data as Float32Array);
}

export const generateExchangeEmbedding = (userMessage: string, assistantMessage: string, toolNames?: string[]): Promise<number[]> =>
  generateEmbedding(exchangeText(userMessage, assistantMessage, toolNames));

/**
 * Texts about nothing in particular. This model finds any two texts 0.72 to 0.9 alike, so no fixed limit tells what is
 * relevant; what is nearer to a query than each of these by a margin is.
 */
export const BACKGROUND_PROBES = [
  '오늘 날씨가 참 좋네요',
  '주말에 뭐 할지 고민 중이야',
  '맛있는 저녁 식사를 했다',
  'The weather is nice today',
  'I went for a walk in the park',
  '음악을 들으면서 휴식을 취했다',
  '새로운 취미를 시작해볼까 생각 중',
  'Let me think about what to do next',
];
const probes = once(async () => {
  const vectors: number[][] = [];
  for (const probe of BACKGROUND_PROBES) vectors.push(await generateEmbedding(probe));
  return vectors;
});

/** The similarity of a query to the probe that is nearest to it. */
export async function queryBaseline(queryEmbedding: number[]): Promise<number> {
  return Math.max(...(await probes()).map((probe) => probe.reduce((dot, x, i) => dot + x * queryEmbedding[i], 0)));
}
