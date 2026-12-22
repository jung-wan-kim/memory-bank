declare const ARGS: {
    install: string[];
    rebuild: string[];
};
/** Is there while npm is at work in the folder. */
export declare const npmLock: (folder: string) => string;
/** Run npm in an install, one at a time: who comes second waits for the first. Whether it worked, as far as is known. */
export declare function npm(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean>;
export {};
