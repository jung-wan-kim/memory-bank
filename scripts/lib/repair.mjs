// The frame of the clean-up commands people run by hand: strict arguments, which database, and a dry run that cannot
// write because the database is open for reading only.
import fs from 'node:fs';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { assertOnlyArgs, parseCliArgs } from '../../dist/cli-args.js';
import { ensureNativeAbi } from '../../dist/node-abi.js';
import { getDbPath } from '../../dist/paths.js';
import { messageOf } from '../../dist/text.js';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * The arguments and the mode they ask for: the first of `modes` whose `flag` is given, and only what that mode allows
 * may stand next to it (`--restore T --dry-run` must not restore). `--db` is always allowed.
 */
export function repairArgs(spec, modes) {
  try {
    const args = parseCliArgs(process.argv.slice(2), spec);
    const given = (flag) => args.flags.has(flag) || args.values[flag] !== undefined;
    const mode = modes.find((m) => m.flag === undefined || given(m.flag));
    assertOnlyArgs(args, ['--db', ...(mode.flag ? [mode.flag] : []), ...(mode.allow ?? [])], mode.label ?? mode.flag);
    return { ...args, mode: mode.flag };
  } catch (error) {
    return fail(messageOf(error));
  }
}

/** Open the database, run `body`, close it. A failure is printed and the exit code is 1. */
export async function withRepairDb(name, args, { write }, body) {
  ensureNativeAbi(name);
  const dbPath = args.values['--db'] || getDbPath();
  if (!fs.existsSync(dbPath)) fail(`no database at ${dbPath}`);
  const db = new Database(dbPath, { readonly: !write, fileMustExist: true });
  try {
    sqliteVec.load(db);
    db.pragma('busy_timeout = 15000');
    console.log('db:', dbPath);
    await body(db);
  } catch (error) {
    console.error(messageOf(error));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
