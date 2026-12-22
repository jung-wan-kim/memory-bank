import fs from 'node:fs';
import path from 'node:path';
import * as fc from 'fast-check';
import { mean_pooling, pipeline, PreTrainedTokenizer, Tensor } from '@xenova/transformers';
import ort from 'onnxruntime-node';
import { afterEach, expect, it, vi } from 'vitest';
import { EMBEDDED_CHARS } from '../src/embedding-version.js';
import { buildVocabulary, readVocabulary, tokenize, type PieceList } from '../src/tokenizer.js';
import { vectorOf } from './kit/embeddings.js';
import { forAll } from './kit/property.js';
import { tempDir } from './kit/world.js';

/** Characters the rules treat in different ways: composed, compatibility, spaces, control, two UTF-16 units. */
const characters = [...'aab▁\u1100\u1161가나ㄱｱア～~ﬁ①  \n\t\u200b\u2028\u0007é', 'e\u0301', '😀'];
const halves = ['\ud83d', '\udc00'];
const special = ['<s>', '<pad>', '</s>', '<unk>', '<mask>'];
/** Few different scores, so that many ways to cut a text are equal, or equal but for the rounding of their sums. */
const score = fc.constantFrom(-0.1, -0.2, -0.3, -0.7, -1.1, -3.3);
const vocabularyOf = (letters: string[]): fc.Arbitrary<PieceList> => {
  const piece = fc.tuple(fc.string({ unit: fc.constantFrom(...letters), minLength: 1, maxLength: 4 }), score);
  return fc.array(piece, { minLength: 1, maxLength: 40 }).map((own) => [...special.slice(0, 4).map((name) => [name, 0] as const), ...new Map(own)]);
};
const textsOf = (letters: string[]): fc.Arbitrary<string[]> => fc.array(fc.string({ unit: fc.constantFrom(...letters), maxLength: 40 }), { minLength: 1, maxLength: 8 });
const vocabularyAndTexts = fc.oneof(
  fc.tuple(vocabularyOf(characters), textsOf([...characters, ...halves, ...special])),
  fc.tuple(vocabularyOf(['a', 'b']), textsOf(['a', 'b', ' '])),
);

/** The tokenizer.json of the model with another vocabulary. */
const tokenizerJson = (vocab: PieceList): object => {
  const spaces = { type: 'Metaspace', replacement: '▁', add_prefix_space: true };
  const mark = (id: string): object => ({ SpecialToken: { id, type_id: 0 } });
  return {
    added_tokens: special.map((content, i) => ({ id: i < 4 ? i : 250_001, content, single_word: false, lstrip: false, rstrip: false, normalized: false, special: true })),
    normalizer: { type: 'Sequence', normalizers: [{ type: 'Precompiled', precompiled_charsmap: '' }, { type: 'Replace', pattern: { Regex: ' {2,}' }, content: ' ' }] },
    pre_tokenizer: spaces,
    post_processor: { type: 'TemplateProcessing', single: [mark('<s>'), { Sequence: { id: 'A', type_id: 0 } }, mark('</s>')], pair: [] },
    decoder: spaces,
    model: { type: 'Unigram', unk_id: 3, vocab },
  };
};
/** The tokens transformers.js makes of a text. The stored vectors were made of them. */
function reference(vocab: PieceList): (text: string) => number[] {
  const tokenizer = new PreTrainedTokenizer(tokenizerJson(vocab), { eos_token: '</s>', unk_token: '<unk>', pad_token: '<pad>', model_max_length: 512 });
  return (text) => Array.from(tokenizer(text, { padding: true, truncation: true }).input_ids.data as BigInt64Array, Number);
}

forAll('a text becomes the tokens it became when the stored vectors were made', [vocabularyAndTexts], ([pieces, texts]) => {
  const expected = reference(pieces);
  const own = readVocabulary(buildVocabulary(pieces));
  for (const text of [...texts, texts.join('').repeat(20)]) expect(tokenize(own, text)).toEqual(expected(text));
}, { runs: 300 });

/** src/embeddings.ts as a process has it that starts now, with `folder` for the models. */
async function freshModule(folder: string): Promise<typeof import('../src/embeddings.js')> {
  vi.resetModules();
  vi.stubEnv('MEMORY_BANK_MODEL_DIR', folder);
  return import('../src/embeddings.js');
}
afterEach(() => {
  vi.doUnmock('@xenova/transformers');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** 'passage: a' with the vocabulary below: start, what it does not know, '▁a', end. */
const TOKENS_OF_A = 4;
const modelThatSays = (vectors: number[][]) => vi.spyOn(ort.InferenceSession, 'create').mockResolvedValue({
  run: async () => ({ last_hidden_state: { data: Float32Array.from(vectors.flat()) } }),
} as unknown as ort.InferenceSession);
const files = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
const fetched = (folder: string, name: string): void => {
  const file = path.join(folder, 'Xenova/multilingual-e5-small', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, name === 'tokenizer.json' ? JSON.stringify(tokenizerJson([...special.slice(0, 4), '▁a'].map((text) => [text, -1]))) : name);
};

forAll('the model is taken only when it was fetched whole, by whichever process', [
  fc.array(fc.record({ gets: fc.nat(files.length), dies: fc.boolean(), anotherIsFirst: fc.boolean() }), { maxLength: 5 }),
], async (attempts) => {
  const folder = tempDir('models');
  const model = path.join(folder, 'Xenova/multilingual-e5-small');
  const env = { cacheDir: '' };
  let attempt = { gets: files.length, dies: false, anotherIsFirst: false };
  let downloads = 0;
  vi.doMock('@xenova/transformers', () => ({
    env,
    pipeline: async () => {
      downloads++;
      files.slice(0, attempt.gets).forEach((name) => fetched(env.cacheDir, name));
      if (attempt.anotherIsFirst) files.forEach((name) => fetched(folder, name));
      if (attempt.dies) fs.cpSync(env.cacheDir, `${model}.4194305`, { recursive: true }); // what stays of a process that is no more
      if (attempt.gets < files.length || attempt.dies) throw new Error('cut off');
      return { dispose: async () => {} };
    },
  }));
  const session = modelThatSays(Array.from({ length: TOKENS_OF_A }, () => [3, 4]));

  for (attempt of [...attempts, { gets: files.length, dies: false, anotherIsFirst: false }]) {
    const before = downloads;
    const had = fs.existsSync(model);
    const { generateEmbedding } = await freshModule(folder);
    const works = await generateEmbedding('a').then((vector) => vector.map(Math.fround).join() === [0.6, 0.8].map(Math.fround).join(), () => false);
    expect(works).toBe(had || attempt.anotherIsFirst || (attempt.gets === files.length && !attempt.dies));
    expect(fs.existsSync(model)).toBe(works);
    expect(downloads - before).toBe(had ? 0 : 1);
    if (works) for (const name of [...files, 'vocabulary.bin']) expect(fs.existsSync(path.join(model, name))).toBe(true);
  }
  expect(fs.readdirSync(path.dirname(model))).toEqual([path.basename(model)]);
  expect(session).toHaveBeenLastCalledWith(path.join(model, 'onnx/model_quantized.onnx'), { intraOpNumThreads: 1, interOpNumThreads: 1 });
}, { runs: 15 });

const listOf = <T>(each: fc.Arbitrary<T>, length: number): fc.Arbitrary<T[]> => fc.array(each, { minLength: length, maxLength: length });
const hidden = fc.integer({ min: 1, max: 6 }).chain((dims) => listOf(listOf(fc.float({ min: -10, max: 10, noNaN: true }), dims), TOKENS_OF_A));
forAll('what the model says of the tokens becomes the vector that was stored for it, to the bit', [hidden], async (vectors) => {
  const folder = tempDir('models');
  files.forEach((name) => fetched(folder, name));
  modelThatSays(vectors);
  const said = new Tensor('float32', Float32Array.from(vectors.flat()), [1, TOKENS_OF_A, vectors[0].length]);
  const expected = mean_pooling(said, new Tensor('int64', new BigInt64Array(TOKENS_OF_A).fill(1n), [1, TOKENS_OF_A])).normalize(2, -1);
  const { generateEmbedding } = await freshModule(folder);
  expect(await generateEmbedding('a')).toEqual(Array.from(expected.data as Float32Array));
}, { runs: 25 });

const anyCall = fc.record({
  call: fc.constantFrom('load', 'baseline', 'query', 'passage'), text: fc.constantFrom('one', 'two', 'z'.repeat(EMBEDDED_CHARS + 9)),
});
forAll('a model is loaded once however many ask at once, and gives whole answers or none', [
  fc.array(fc.array(anyCall, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 4 }),
  fc.uniqueArray(fc.integer({ min: 1, max: 14 }), { maxLength: 3 }), fc.boolean(), fc.constantFrom('intfloat/E5-base', 'BAAI/bge-m3'),
], async (rounds, badTexts, isBadLoad, name) => {
  vi.stubEnv('MEMORY_BANK_EMBEDDING_MODEL', name);
  let [loads, texts, isLoaded] = [0, 0, false];
  vi.doMock('@xenova/transformers', () => ({
    env: {},
    pipeline: async () => {
      if (++loads === 1 && isBadLoad) throw new Error('no model');
      isLoaded = true;
      return async (text: string) => {
        if (badTexts.includes(++texts)) throw new Error('no vector');
        return { data: Float32Array.from(vectorOf(text)) };
      };
    },
  }));
  const out = [vi.spyOn(process.stdout, 'write'), vi.spyOn(console, 'log')];
  const model = await freshModule(tempDir('models'));
  const query = vectorOf('a question');
  /** The models of this family tell what is looked for from what is stored by a word in front, and others would take it for a part of the text. */
  const exact = (mode: string, text: string): number[] =>
    Array.from(Float32Array.from(vectorOf(`${/e5/i.test(name) ? `${mode}: ` : ''}${text.slice(0, EMBEDDED_CHARS)}`)));
  const similarity = (probe: string): number => exact('passage', probe).reduce((sum, x, i) => sum + x * query[i], 0);
  const answers: Record<string, (text: string) => [Promise<unknown>, unknown]> = {
    load: () => [model.initEmbeddings(), undefined],
    baseline: () => [model.queryBaseline(query), Math.max(...model.BACKGROUND_PROBES.map(similarity))],
    query: (text) => [model.generateEmbedding(text, 'query'), exact('query', text)],
    passage: (text) => [model.generateEmbedding(text), exact('passage', text)],
  };
  for (const round of rounds) {
    expect(model.embeddingsReady()).toBe(isLoaded);
    const asked = round.map(({ call, text }) => answers[call](text));
    for (const [i, answer] of (await Promise.allSettled(asked.map(([promise]) => promise))).entries()) {
      if (answer.status === 'rejected') expect(String(answer.reason)).toMatch(/no (model|vector)/);
      else expect(answer.value).toEqual(asked[i][1]);
      if (answer.status === 'fulfilled' && Array.isArray(answer.value)) answer.value.fill(0); // its own affair, not the next one's
    }
  }
  expect(loads).toBe(isBadLoad && isLoaded ? 2 : 1);
  expect(out.flatMap((spy) => spy.mock.calls)).toEqual([]); // what a hook prints goes into the session
  for (const spy of out) spy.mockRestore();
}, { runs: 80 });

const cache = path.resolve(__dirname, '..', 'node_modules/@xenova/transformers/.cache');
it.skipIf(!fs.existsSync(path.join(cache, 'Xenova/multilingual-e5-small')))('the model itself gives the vectors transformers.js gave', async () => {
  const { generateEmbedding } = await freshModule(cache);
  const extract = await pipeline('feature-extraction', 'Xenova/multilingual-e5-small');
  for (const text of ['배포를 어떻게 하기로 했나', 'Why <s>not</s> PostgreSQL? 😀 ～', 'ＡＢＣ ① ﬁ\n\n\t끝'.repeat(200)]) {
    const { data } = await extract(`passage: ${text.slice(0, 2000)}`, { pooling: 'mean', normalize: true });
    expect(await generateEmbedding(text)).toEqual(Array.from(data as Float32Array));
  }
}, 120_000);
