/**
 * What only a session's own process can say: where it runs and how it writes dates. Code a shared server loads must
 * not ask, its process belongs to no session (test/source-rules.test.ts).
 */
/** The working directory of this process, or null when it cannot be read (it was removed). */
export declare function ownCwd(): string | null;
/** The locale Node made of LANG and LC_*, or null when it is none that can be passed on. */
export declare function ownLocale(): string | null;
