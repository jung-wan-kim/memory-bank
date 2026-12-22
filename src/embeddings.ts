import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ort from 'onnxruntime-node';
import { DEFAULT_MODEL, EMBEDDED_CHARS, EMBEDDING_MODEL, EMBEDDING_VERSION, exchangeText } from './embedding-version.js';
import { readJson, replaceFile } from './files.js';
import { getIndexDir } from './paths.js';
import { isRunning } from './proc.js';
import { buildVocabulary, readVocabulary, tokenize, type PieceList } from './tokenizer.js';

export { EMBEDDING_MODEL, EMBEDDING_VERSION };

export type EmbeddingMode = 'query' | 'passage';
type Embed = (text: string) => Promise<ArrayLike<number>>;

/**
 * Four threads are as fast as one for every core, which is what the runtime starts by itself, and take a fifth less
 * processor time (docs/bench/2026-12-23-speed.md). It reads these options only when it is given the model as a file.
 */
const THREADS = { intraOpNumThreads: Math.min(4, os.availableParallelism()), interOpNumThreads: 1 }; // configurable-ok: measured

const MODELS = process.env.MEMORY_BANK_MODEL_DIR || path.join(getIndexDir(), 'models');
const FOLDER = path.join(MODELS, DEFAULT_MODEL);

/**
 * Let transformers.js fetch the model, into a folder that gets its name when all of it is there: a download that was
 * cut off is never taken for the model.
 */
async function fetchDefaultModel(): Promise<void> {
  const own = `${FOLDER}.${process.pid}`;
  try {
    const { env, pipeline } = await import('@xenova/transformers');
    env.cacheDir = own;
    await (await pipeline('feature-extraction', DEFAULT_MODEL)).dispose();
    fs.renameSync(path.join(own, DEFAULT_MODEL), FOLDER);
  } catch (error) {
    if (!fs.existsSync(FOLDER)) throw error; // else another process was first
  } finally {
    fs.rmSync(own, { recursive: true, force: true });
  }
}

/** What is left of the downloads of processes that ended before they were done. */
function removeCutOffDownloads(): void {
  const parent = path.dirname(FOLDER);
  fs.mkdirSync(parent, { recursive: true });
  for (const name of fs.readdirSync(parent)) {
    const [, pid] = name.split(`${path.basename(FOLDER)}.`);
    if (pid && !isRunning(Number(pid))) fs.rmSync(path.join(parent, name), { recursive: true, force: true });
  }
}

/** The default model without transformers.js, which takes most of a second and 500 MB to get ready. */
async function loadDefaultModel(): Promise<Embed> {
  removeCutOffDownloads();
  if (!fs.existsSync(FOLDER)) await fetchDefaultModel();
  const vocabularyFile = path.join(FOLDER, 'vocabulary.bin');
  if (!fs.existsSync(vocabularyFile)) {
    const tokenizer = readJson<{ model: { vocab: PieceList } }>(path.join(FOLDER, 'tokenizer.json'));
    replaceFile(vocabularyFile, buildVocabulary(tokenizer!.model.vocab));
  }
  const vocabulary = readVocabulary(fs.readFileSync(vocabularyFile));
  const session = await ort.InferenceSession.create(path.join(FOLDER, 'onnx', 'model_quantized.onnx'), THREADS);
  return async (text) => {
    const tokens = tokenize(vocabulary, text);
    const input = (valueOf: (token: number) => number): ort.Tensor =>
      new ort.Tensor('int64', BigInt64Array.from(tokens, (token) => BigInt(valueOf(token))), [1, tokens.length]);
    const { last_hidden_state: hidden } = await session.run({
      input_ids: input((token) => token), attention_mask: input(() => 1), token_type_ids: input(() => 0),
    });
    return meanOf(hidden.data as Float32Array, tokens.length);
  };
}

/** The mean of the vectors of the tokens, with length 1. Rounded to 32 bits at each step, as the stored vectors were. */
function meanOf(hidden: Float32Array, tokens: number): Float32Array {
  const mean = new Float32Array(hidden.length / tokens);
  mean.forEach((_, i) => {
    let sum = 0;
    for (let at = i; at < hidden.length; at += mean.length) sum += hidden[at];
    mean[i] = sum / tokens;
  });
  const length = Math.fround(mean.reduce((sum, x) => Math.fround(sum + x * x), 0) ** 0.5);
  return mean.map((x) => x / length);
}

/** A model the user chose (MEMORY_BANK_EMBEDDING_MODEL): whatever transformers.js can run. */
async function loadChosenModel(): Promise<Embed> {
  const { env, pipeline } = await import('@xenova/transformers');
  env.cacheDir = MODELS;
  const extract = await pipeline('feature-extraction', EMBEDDING_MODEL);
  return async (text) => (await extract(text, { pooling: 'mean', normalize: true })).data as Float32Array;
}

/** `make` at the first call; whoever calls meanwhile or later gets the same result, and a failure is tried again. */
function once<T>(make: () => Promise<T>): () => Promise<T> {
  let made: Promise<T> | undefined;
  return () => made ??= make().catch((error) => {
    made = undefined;
    throw error;
  });
}

let ready = false;
const model = once(async (): Promise<Embed> => {
  // To stderr: what a hook prints on stdout goes into the session.
  console.error(`Loading embedding model ${EMBEDDING_MODEL} (first run may take time)...`);
  const embed = await (EMBEDDING_MODEL === DEFAULT_MODEL ? loadDefaultModel : loadChosenModel)();
  console.error('Embedding model loaded');
  ready = true;
  return embed;
});

export const initEmbeddings = async (): Promise<void> => { await model(); };
export const embeddingsReady = (): boolean => ready;

/** Vectors of the last queries: a search asks for the same one twice. */
const QUERIES_KEPT = 32; // configurable-ok
const queries = new Map<string, number[]>();

/** The vector of a stored text ('passage') or of what someone looks for ('query'): the e5 models tell the two apart by a word in front. */
export async function generateEmbedding(text: string, mode: EmbeddingMode = 'passage'): Promise<number[]> {
  const known = mode === 'query' ? queries.get(text) : undefined;
  const prefix = EMBEDDING_MODEL.toLowerCase().includes('e5') ? `${mode}: ` : '';
  const embedding = known ?? Array.from(await (await model())(prefix + text.slice(0, EMBEDDED_CHARS)));
  if (mode === 'query') {
    queries.delete(text);
    queries.set(text, embedding);
    if (queries.size > QUERIES_KEPT) queries.delete(queries.keys().next().value as string);
  }
  return embedding.slice();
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
