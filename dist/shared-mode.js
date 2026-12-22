import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { indexDirOf } from './paths.js';
import { packageAt } from './proc.js';
import { distFingerprint, serverEnvFor, sharedServerIdentity, sharedSocketPathIn } from './shared-identity.js';
/** A file with this name in the index dir turns the shared server off for every session that starts after it. */
export const SHARED_SWITCH_FILE = 'shared-server.off';
/**
 * Whether the session whose entry file is `entryUrl` uses a shared server, and which, from what is on disk now. Creates
 * and starts nothing. The switches come first: they are the way to run without the rest.
 */
export function sharedMode({ entryUrl, env, cwd, platform = process.platform }) {
    const local = (reason) => ({ kind: 'session-local', reason });
    if (/^(0|false|off|no)$/i.test(env.MEMORY_BANK_SHARED_SERVER ?? ''))
        return local('switch-off');
    if (platform === 'win32')
        return local('windows');
    const entry = fileURLToPath(entryUrl);
    if (path.extname(entry) !== '.js')
        return local('source-run');
    const serverEnv = serverEnvFor(env, cwd);
    const indexDir = serverEnv && indexDirOf(serverEnv);
    if (indexDir && fs.existsSync(path.join(indexDir, SHARED_SWITCH_FILE)))
        return local('switch-off-file');
    const distDir = path.dirname(entry);
    const serverEntry = path.join(distDir, 'shared-server.js');
    if (!fs.existsSync(serverEntry))
        return { kind: 'broken', reason: 'server-file-missing' };
    const version = packageAt(path.join(distDir, '..'))?.version;
    if (typeof version !== 'string' || version === '')
        return { kind: 'broken', reason: 'no-version' };
    if (!serverEnv || !indexDir)
        return local('relative-path');
    const identity = sharedServerIdentity({ version, fingerprint: distFingerprint(distDir), serverEnv });
    const socketPath = sharedSocketPathIn(indexDir, version, identity);
    if (socketPath === null)
        return local('socket-path-too-long');
    return { kind: 'shared', socketPath, indexDir, identity, version, serverEnv, serverEntry };
}
