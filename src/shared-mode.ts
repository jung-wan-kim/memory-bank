import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexDirOf } from './paths.js';
import { packageAt } from './proc.js';
import { distFingerprint, serverEnvFor, sharedServerIdentity, sharedSocketPathIn } from './shared-identity.js';

/** A file with this name in the index dir turns the shared server off for every session that starts after it. */
export const SHARED_SWITCH_FILE = 'shared-server.off';

/** Why a session runs a server of its own: it was asked to, or a shared one is not possible here. The answers are the same. */
export type SessionLocalReason =
  | 'switch-off' | 'switch-off-file' | 'windows' | 'source-run' | 'relative-path' | 'socket-path-too-long';

/** What an install lacks to run at all. Not a reason to run some other way: that would hide it. */
export type BrokenReason = 'server-file-missing' | 'no-version';

export type SharedMode =
  | {
      kind: 'shared';
      socketPath: string;
      indexDir: string;
      identity: string;
      version: string;
      serverEnv: Record<string, string>;
      /** dist/shared-server.js next to the entry file. */
      serverEntry: string;
    }
  | { kind: 'session-local'; reason: SessionLocalReason }
  | { kind: 'broken'; reason: BrokenReason };

/**
 * Whether the session whose entry file is `entryUrl` uses a shared server, and which, from what is on disk now. Creates
 * and starts nothing. The switches come first: they are the way to run without the rest.
 */
export function sharedMode({ entryUrl, env, cwd, platform = process.platform }: {
  entryUrl: string; env: NodeJS.ProcessEnv; cwd: string | null; platform?: NodeJS.Platform;
}): SharedMode {
  const local = (reason: SessionLocalReason): SharedMode => ({ kind: 'session-local', reason });
  if (/^(0|false|off|no)$/i.test(env.MEMORY_BANK_SHARED_SERVER ?? '')) return local('switch-off');
  if (platform === 'win32') return local('windows');
  const entry = fileURLToPath(entryUrl);
  if (path.extname(entry) !== '.js') return local('source-run');
  const serverEnv = serverEnvFor(env, cwd);
  const indexDir = serverEnv && indexDirOf(serverEnv);
  if (indexDir && fs.existsSync(path.join(indexDir, SHARED_SWITCH_FILE))) return local('switch-off-file');

  const distDir = path.dirname(entry);
  const serverEntry = path.join(distDir, 'shared-server.js');
  if (!fs.existsSync(serverEntry)) return { kind: 'broken', reason: 'server-file-missing' };
  const version = packageAt(path.join(distDir, '..'))?.version;
  if (typeof version !== 'string' || version === '') return { kind: 'broken', reason: 'no-version' };
  if (!serverEnv || !indexDir) return local('relative-path');
  const identity = sharedServerIdentity({ version, fingerprint: distFingerprint(distDir), serverEnv });
  const socketPath = sharedSocketPathIn(indexDir, version, identity);
  if (socketPath === null) return local('socket-path-too-long');
  return { kind: 'shared', socketPath, indexDir, identity, version, serverEnv, serverEntry };
}
