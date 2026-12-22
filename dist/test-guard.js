import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/**
 * Keeps tests away from the real database. A test that forgets to name a database gets the path of the real one, and
 * opening that brings its tables up to date: code that was never released did that to one of 4 GB once.
 *
 * test/setup.ts turns it on with a variable of its own. VITEST will not do: that is set too in a session that the tests
 * of some other project started, and there the real database is meant.
 */
export const TEST_GUARD_ENV = 'MEMORY_BANK_TEST_GUARD';
/** One more folder to keep away from, for the tests of this. */
export const TEST_GUARD_EXTRA_ROOT_ENV = 'MEMORY_BANK_TEST_GUARD_EXTRA_ROOT';
/** The home of the account, whatever HOME says: tests put another one there. */
function homeOfAccount() {
    try {
        return os.userInfo().homedir;
    }
    catch {
        return os.homedir();
    }
}
/** Where a path leads, all links followed, also those to what is not there yet: opening a database there would make it. */
function whereTo(file, links = 40) {
    try {
        return fs.realpathSync.native(file);
    }
    catch { /* not all of it is there */ }
    const parent = path.dirname(file);
    if (parent === file)
        return file;
    const here = path.join(whereTo(parent, links), path.basename(file));
    let target;
    try {
        target = fs.readlinkSync(here);
    }
    catch {
        return here;
    }
    return links > 0 ? whereTo(path.resolve(path.dirname(here), target), links - 1) : here;
}
const isIn = (root, file) => {
    const rest = path.relative(root, file);
    return rest !== '..' && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest);
};
/** Throws when a test is about to open a database in the config dir of the account. */
export function assertNotLiveDbUnderTest(dbPath, env = process.env) {
    if (env[TEST_GUARD_ENV] !== '1')
        return;
    const file = path.resolve(dbPath);
    for (const root of [path.join(homeOfAccount(), '.config', 'superpowers'), env[TEST_GUARD_EXTRA_ROOT_ENV]]) {
        if (!root || !(isIn(path.resolve(root), file) || isIn(whereTo(path.resolve(root)), whereTo(file))))
            continue;
        throw new Error(`memory-bank test guard: refusing to open ${dbPath} — it is under the live config dir ${root}. `
            + 'Point MEMORY_BANK_CONFIG_DIR (or MEMORY_BANK_DB_PATH / TEST_DB_PATH) at a temp dir; test/setup.ts sets one when none is given.');
    }
}
