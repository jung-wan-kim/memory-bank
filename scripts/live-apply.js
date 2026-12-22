#!/usr/bin/env node
/**
 * Put the code of this version into the folders of older ones, so that sessions that are open go on with it: a hook is a
 * new process every time, and the wrapper starts its server again when the version on disk is another (src/supervisor.ts).
 *
 * node_modules stays as it is, so a folder that needs other dependencies is left alone. What a folder had is kept beside
 * it, once for each version. package.json goes in last: as long as it is the old one, the next run does it all again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { takeLock } from '../dist/pid-lock.js';
import { INSTALL_DIR, isProgram, packageAt } from '../dist/proc.js';
import { compareVersions } from '../dist/version-guard.js';

/** Made on this computer from the user's own data (ui/relations/generate-data.mjs): it belongs to the folder it is in. */
const OWN_DATA = path.join('ui', 'relations', 'data.json');

const isVersion = (name) => /^\d+(\.\d+)*$/.test(name);
const dependenciesOf = ({ dependencies, optionalDependencies }) => JSON.stringify(Object.entries({ ...dependencies, ...optionalDependencies }).sort());

function copy(from, to, item) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(path.join(from, item), to, { recursive: true, filter: (file) => path.relative(from, file) !== OWN_DATA });
}

/** Whoever looks at an item of the folder finds the old one or the new one, whole; of one that is a folder, for a moment none. */
function replaceItem(root, dir, item) {
  const [mine, next, old] = [path.join(dir, item), path.join(dir, `${item}.live-apply.new`), path.join(dir, `${item}.live-apply.old`)];
  if (!fs.existsSync(mine) && fs.existsSync(old)) fs.renameSync(old, mine); // a run broke off in that moment
  copy(root, next, item);
  const own = path.join(dir, OWN_DATA);
  if (own.startsWith(mine + path.sep) && fs.existsSync(own)) fs.cpSync(own, path.join(next, path.relative(mine, own)));
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.statSync(mine, { throwIfNoEntry: false })?.isDirectory()) fs.renameSync(mine, old);
  fs.renameSync(next, mine);
  fs.rmSync(old, { recursive: true, force: true });
}

/** `root` is a folder <cache>/<version>. Returns which folders beside it have the code of it now, and which do not and why. */
export function liveApply(root, log = console.error) {
  const [base, own, pkg] = [path.dirname(root), path.basename(root), packageAt(root)];
  const [applied, skipped] = [[], []];
  if (!isVersion(own) || !pkg?.version) return { applied, skipped, reason: 'this is no folder of the plugin cache' };
  const older = () => fs.readdirSync(base).filter((name) => {
    if (!isVersion(name) || name === own) return false;
    const theirs = packageAt(path.join(base, name)); // none: a run broke off here
    const reason = !fs.lstatSync(path.join(base, name)).isDirectory() ? 'it is no folder, or a link that leads out of the cache'
      : theirs?.version && compareVersions(theirs.version, pkg.version) >= 0 ? 'same or newer'
        : theirs && dependenciesOf(theirs) !== dependenciesOf(pkg) ? 'its dependencies are others: it needs an install' : null;
    if (reason) skipped.push({ dir: name, reason });
    return !reason;
  });
  if (older().length === 0) return { applied, skipped };

  // One run at a time: a slow one of an older version would put its code over what a newer one has just written.
  const lock = takeLock(path.join(base, '.live-apply.lock'), { directory: true });
  if (!lock.acquired) return { applied, skipped, reason: lock.problem ?? 'another run is at it' };
  try {
    const items = [...new Set(pkg.files.map((file) => file.split('/')[0]))].filter((item) => item !== 'package.json' && fs.existsSync(path.join(root, item)));
    skipped.length = 0;
    for (const name of older()) {
      const dir = path.join(base, name);
      const from = packageAt(dir)?.version ?? null;
      const kept = path.join(path.dirname(base), '.live-apply-backup', `${name}-${from ?? 'unknown'}`);
      if (!fs.existsSync(kept)) {
        fs.mkdirSync(`${kept}.new`, { recursive: true });
        for (const item of [...items, 'package.json']) if (fs.existsSync(path.join(dir, item))) copy(dir, path.join(`${kept}.new`, item), item);
        fs.renameSync(`${kept}.new`, kept);
      }
      for (const item of [...items, 'package.json']) replaceItem(root, dir, item);
      applied.push({ dir: name, from, to: pkg.version });
      log(`[live-apply] ${name}: ${from ?? 'broken'} -> ${pkg.version} (live sessions pick this up without restart)`);
    }
    return { applied, skipped };
  } finally {
    lock.release();
  }
}

if (isProgram(import.meta.url)) {
  const { applied, skipped, reason } = liveApply(INSTALL_DIR);
  console.error(`[live-apply] applied=${applied.length} skipped=${skipped.length}${reason ? ` (${reason})` : ''}`);
}
