#!/usr/bin/env node
/**
 * The hash of the native client's sources - Cargo.toml, Cargo.lock, everything in src/, and the protocol it shares with
 * the daemon (src/inject-protocol.ts): what SRC_HASH holds and what a client is built with. The hook runs a client only
 * when the two are the same.
 *
 *   node scripts/native-src-hash.mjs            print it
 *   node scripts/native-src-hash.mjs --check    exit 1 when SRC_HASH says something else
 *   node scripts/native-src-hash.mjs --write    put it into SRC_HASH
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const CRATE = fileURLToPath(new URL('../native/inject-client', import.meta.url));

export function nativeSrcHash(crate = CRATE) {
  const inSrc = fs.readdirSync(path.join(crate, 'src'), { recursive: true }).map((name) => path.join('src', name));
  const isFile = (name) => fs.statSync(path.join(crate, name), { throwIfNoEntry: false })?.isFile();
  const files = ['Cargo.toml', 'Cargo.lock', '../../src/inject-protocol.ts', ...inSrc].filter(isFile);
  const hash = createHash('sha256');
  for (const name of files.sort()) hash.update(`${name}\0`).update(fs.readFileSync(path.join(crate, name))).update('\0');
  return hash.digest('hex').slice(0, 16);
}

// Real paths: the plugin may be reached through a link, and the URL of a module never has one in it.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const hash = nativeSrcHash();
  const pin = path.join(CRATE, 'SRC_HASH');
  if (process.argv.includes('--write')) fs.writeFileSync(pin, `${hash}\n`);
  const written = fs.existsSync(pin) ? fs.readFileSync(pin, 'utf8').trim() : '(none)';
  if (process.argv.includes('--check') && written !== hash) {
    console.error(`native-src-hash: SRC_HASH=${written} but sources hash to ${hash} — run: node scripts/native-src-hash.mjs --write`);
    process.exitCode = 1;
  } else {
    console.log(hash);
  }
}
