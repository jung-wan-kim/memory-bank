/** Which model makes the vectors and what of a turn it reads: apart from embeddings.ts, which loads the model's runtime. */
export declare const DEFAULT_MODEL = "Xenova/multilingual-e5-small";
export declare const EMBEDDING_MODEL: string;
/** Numbers above it are of models that a user chose. They are made of the name, so none of them is newer than another. */
export declare const RELEASED_VERSIONS_MAX = 999;
export declare function modelVersion(model: string): number;
export declare const EMBEDDING_VERSION: number;
/** The model takes 512 tokens; nothing after this many characters gets into a vector. */
export declare const EMBEDDED_CHARS = 2000;
/** What is embedded of a turn: turns for which it is the same have the same vector. */
export declare const exchangeText: (user: string, assistant: string, tools?: readonly string[]) => string;
