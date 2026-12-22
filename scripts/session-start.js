#!/usr/bin/env node
/**
 * SessionStart hook, `async`: brings the plugin up to date on this computer and sets off what has not been done for long.
 *
 * Most sessions find nothing to do, and finding that out takes a look at some files. What is due is started and not
 * waited for, because what this prints about newer versions reaches the session only when this process ends.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reasonNotToImport, reasonNotToSync } from '../dist/due.js';
import { replaceFile } from '../dist/files.js';
import { compatibleNode } from '../dist/node-abi.js';
import { getIndexDir } from '../dist/paths.js';
import { INSTALL_DIR, startDetached } from '../dist/proc.js';
import { messageOf } from '../dist/text.js';
import { checkVersion } from './version-drift-check.js';

const textOf = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

/**
 * The commands of the plugin under their short names too: /show-dashboard. Claude Code puts the folder of the plugin into
 * a command only when that belongs to the plugin, so in these copies it is written out, and again when it has moved.
 */
function installCommands() {
  const root = process.env.CLAUDE_PLUGIN_ROOT || INSTALL_DIR;
  const folder = path.join(os.homedir(), '.claude', 'commands');
  fs.mkdirSync(folder, { recursive: true });
  for (const name of fs.readdirSync(path.join(root, 'commands')).filter((file) => file.endsWith('.md'))) {
    const text = textOf(path.join(root, 'commands', name)).replaceAll('${CLAUDE_PLUGIN_ROOT}', () => root);
    if (textOf(path.join(folder, name)) !== text) replaceFile(path.join(folder, name), text, 0o644);
  }
}

/** Set off what is due. better-sqlite3 is looked at only when something is that needs it. */
function startWhatIsDue() {
  const due = [['dist/sync-cli.js', reasonNotToSync], ['scripts/sync-import-hook.js', reasonNotToImport]].filter(([, reasonNot]) => !reasonNot());
  const node = due.length > 0 ? compatibleNode('session-start') : null;
  if (node) for (const [program] of due) startDetached(program, [], { by: node });
}

/** The client of the prompt hook is built from its sources, which an update may have changed. The script says why it does not. */
function buildNativeClient() {
  const wanted = textOf(path.join(INSTALL_DIR, 'native', 'inject-client', 'SRC_HASH'))?.trim();
  const has = textOf(path.join(getIndexDir(), 'bin', `memory-bank-inject-client-${wanted}.srchash`))?.trim();
  if (has !== wanted && process.platform !== 'win32') startDetached('scripts/build-native-client.sh', [], { by: 'bash' });
}

for (const step of [installCommands, startWhatIsDue, buildNativeClient]) {
  try { step(); } catch (error) { console.error(`session-start: ${step.name}: ${messageOf(error)}`); }
}
const news = await checkVersion();
if (news) console.log(news);
