// The frame of the clean-up commands people run by hand: strict arguments, which database, and a dry run that cannot
// write because the database is open for reading only.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { assertOnlyArgs, parseCliArgs } from '../../dist/cli-args.js';
import { initDatabase } from '../../dist/db.js';
import { ensureNativeAbi } from '../../dist/node-abi.js';
import { getDbPath } from '../../dist/paths.js';
import { messageOf } from '../../dist/text.js';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * The arguments and the mode they ask for: the first of `modes` whose `flag` is given, and only what that mode allows
 * may stand next to it (`--restore T --dry-run` must not restore). `--db` is always allowed. `check` may refuse more.
 */
export function repairArgs(spec, modes, { prefix = '', usage = [], check = () => {} } = {}) {
  try {
    const args = parseCliArgs(process.argv.slice(2), spec);
    const given = (flag) => args.flags.has(flag) || args.values[flag] !== undefined;
    const mode = modes.find((m) => m.flag === undefined || given(m.flag));
    assertOnlyArgs(args, ['--db', ...(mode.flag ? [mode.flag] : []), ...(mode.allow ?? [])], mode.label ?? mode.flag);
    check(args);
    return { ...args, mode: mode.flag };
  } catch (error) {
    return fail([prefix + messageOf(error), ...usage].join('\n'));
  }
}

/** The command of a mode: `look` without one, else what changes the database, whole or not at all, with a new undo file. */
export function runMode(name, args, { look, ...changes }) {
  return withRepairDb(name, args, { write: args.mode !== undefined, prefix: `${name}: ` }, (db, file) => {
    if (args.mode === undefined) return look(db);
    try {
      const time = new Date().toISOString().replace(/[-:.]/g, '');
      return changes[args.mode](db, file, args.values['--undo-file'] || path.join(path.dirname(file), `${name}-undo-${time}.jsonl`));
    } catch (error) {
      throw new Error(`${args.mode.slice(2)} failed, no row changed: ${messageOf(error)}`);
    }
  });
}

/** A number from the environment or the command line within its bounds. One that cannot be used is said, with what is. */
export function numberSetting(name, raw, { fallback, min, max, whole = true }) {
  if (raw === undefined || raw === '') return fallback;
  const number = /^\d+(\.\d+)?$/.test(raw) && !(whole && raw.includes('.')) ? Number(raw) : fallback;
  const used = Math.min(Math.max(number, min), max);
  if (String(used) !== raw) console.error(`${name}=${raw}: ${used} is used (${whole ? 'a whole number' : 'a number'} from ${min} to ${max})`);
  return used;
}

/**
 * Open the database, run `body`, close it. A failure is printed and the exit code is 1. `args`: the arguments of a
 * command that takes --db, which then says what it opens; null for one that does not. `migrate`: bring the tables of
 * an older version up to date before writing; `none`: what to say when there is no database, if that is no failure.
 */
export async function withRepairDb(name, args, { write, migrate = false, none, prefix = '' }, body) {
  ensureNativeAbi(name);
  const file = args?.values['--db'] || getDbPath();
  if (!fs.existsSync(file)) return none ? console.log(none) : fail(`${prefix}no database at ${file}`);
  const db = write && migrate ? initDatabase(file) : new Database(file, { readonly: !write, fileMustExist: true });
  try {
    sqliteVec.load(db);
    db.pragma('busy_timeout = 15000');
    if (args) console.log('db:', file);
    await body(db, file);
  } catch (error) {
    console.error(prefix + messageOf(error));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
