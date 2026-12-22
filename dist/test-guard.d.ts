/**
 * Keeps tests away from the real database. A test that forgets to name a database gets the path of the real one, and
 * opening that brings its tables up to date: code that was never released did that to one of 4 GB once.
 *
 * test/setup.ts turns it on with a variable of its own. VITEST will not do: that is set too in a session that the tests
 * of some other project started, and there the real database is meant.
 */
export declare const TEST_GUARD_ENV = "MEMORY_BANK_TEST_GUARD";
/** One more folder to keep away from, for the tests of this. */
export declare const TEST_GUARD_EXTRA_ROOT_ENV = "MEMORY_BANK_TEST_GUARD_EXTRA_ROOT";
/** Throws when a test is about to open a database in the config dir of the account. */
export declare function assertNotLiveDbUnderTest(dbPath: string, env?: NodeJS.ProcessEnv): void;
