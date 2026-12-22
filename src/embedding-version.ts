import { createHash } from 'node:crypto';

/** Which model makes the vectors and what of a turn it reads: apart from embeddings.ts, which loads the model's runtime. */
export const DEFAULT_MODEL = 'Xenova/multilingual-e5-small';
export const EMBEDDING_MODEL = process.env.MEMORY_BANK_EMBEDDING_MODEL || DEFAULT_MODEL;
/** The models of the releases, oldest first. Vectors of two models cannot be compared, so a row has the number of its model. */
const RELEASED = ['Xenova/all-MiniLM-L6-v2', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2', DEFAULT_MODEL];
/** Numbers above it are of models that a user chose. They are made of the name, so none of them is newer than another. */
export const RELEASED_VERSIONS_MAX = 999;
export function modelVersion(model: string): number {
  const digest = createHash('sha256').update(model).digest('hex');
  return RELEASED.indexOf(model) + 1 || RELEASED_VERSIONS_MAX + 1 + parseInt(digest.slice(0, 13), 16);
}
export const EMBEDDING_VERSION = modelVersion(EMBEDDING_MODEL);

/** The model takes 512 tokens; nothing after this many characters gets into a vector. */
export const EMBEDDED_CHARS = 2000;
/** What is embedded of a turn: turns for which it is the same have the same vector. */
export const exchangeText = (user: string, assistant: string, tools: readonly string[] = []): string =>
  `User: ${user}\n\nAssistant: ${assistant}${tools.length > 0 ? `\n\nTools: ${tools.join(', ')}` : ''}`.slice(0, EMBEDDED_CHARS);
