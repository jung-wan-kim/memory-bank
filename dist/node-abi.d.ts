/** The ABI a native module was compiled for, from what node says when it does not load it; null for any other error. */
export declare function requiredNativeAbi(error: unknown): number | null;
/** Where a node can be: the one the user names, those in the PATH, and those of Homebrew and the version managers. */
export declare function candidateNodes(env?: NodeJS.ProcessEnv, home?: string, root?: string): string[];
/** The ABI better-sqlite3 needs when that is not the one of this process; null when it loads, or fails for another reason. */
export declare function nativeAbiMismatch(): number | null;
/** A node for the installed addon: this one, or another that is installed; null, and a line that says so, when there is none. */
export declare function compatibleNode(label: string, need?: number | null): string | null;
/** For a process that lives long. */
export declare const compatibleNodeFor: (root: string, label: string) => string | null;
/**
 * Call it first in a program that a host starts, before stdin is read: under a node that does not fit the program goes on
 * as a child under one that does, with the same stdin, for as long as it takes, and ends as that one ends.
 */
export declare function ensureNativeAbi(label: string): void;
/** Run a program again whose stdin has been read already. Null when it did well, else why it did not. */
export declare function rerunWithInput(node: string, script: string, input: string, env: Record<string, string>, timeout: number): string | null;
