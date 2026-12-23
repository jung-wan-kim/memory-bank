declare const ARGS: {
    install: string[];
    rebuild: string[];
};
/** Is there while npm is at work in the folder. */
export declare const npmLock: (folder: string) => string;
/**
 * Run npm in an install, one at a time: who comes second waits for the first, and does it when that one was ended midway.
 * Whether it worked, or null when the first one did it: how that went is not known.
 */
export declare function npm(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean | null>;
/**
 * The same, by a process that goes on when this one is ended. An install can take minutes. A host gives a server half a
 * minute to answer and ends it then, and who closes a terminal ends all that runs in it. npm takes back what it has done
 * when it is ended, so the next session would begin anew, and the one after that. One that is at work already is waited
 * for in this process, so that a session that is ended meanwhile leaves nothing more behind.
 */
export declare function npmThatGoesOn(folder: string, what: keyof typeof ARGS, why: string, say: (text: string) => void): Promise<boolean>;
export {};
