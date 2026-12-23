import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_UNIX_SOCKET_PATH_BYTES } from './version-guard.js';
const KINDS = [
    [null, /^(CLAUDE_CODE_(SESSION_ID|MESSAGING_SOCKET|MESSAGING_TOKEN|SSE_PORT)|CLAUDE_(PROJECT_DIR|PLUGIN_ROOT|PLUGIN_DATA|ENV_FILE))$/],
    [null, /^MEMORY_BANK_(SHARED_SERVER$|INJECT_REQ_ID$|RELAY_|WRAPPER_)/],
    ['passthrough', /^(PATH|USER|LOGNAME|SHELL|TMPDIR)$/],
    ['identity', /^(MEMORY_BANK_|TEST_)/],
    ['identity', /^(HOME|XDG_CONFIG_HOME|PERSONAL_SUPERPOWERS_DIR|CONVERSATION_SEARCH_EXCLUDE_PROJECTS|TZ)$/],
    ['identity', /^(HTTPS_PROXY|HTTP_PROXY|NO_PROXY|ALL_PROXY|https_proxy|http_proxy|no_proxy|all_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR)$/],
    ['child', /^(ANTHROPIC_|_?CLAUDE_|DISABLE_|ENABLE_|(CLAUDECODE|API_TIMEOUT_MS|MAX_THINKING_TOKENS)$)/],
    ['child', /^(LANG|LC_(ALL|MESSAGES|TIME|NUMERIC|CTYPE|COLLATE))$/],
    // Where the account of a cloud provider comes from, and how its endpoint is reached.
    ['child', /^(AWS_|GOOGLE_|CLOUD_ML_|VERTEX_|CLOUDSDK_|GCLOUD_|GCE_METADATA_|AZURE_|IDENTITY_|IMDS_|MSI_|MSAL_)/],
    ['child', /^(METADATA_SERVER_DETECTION|DETECT_GCP_RETRIES|NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_SYSTEM_CA|NODE_USE_ENV_PROXY)$/],
];
export const serverEnvKind = (name) => KINDS.find(([, names]) => names.test(name))?.[0] ?? null;
const IS_PATH = /(_DIR|_FILE|_PATH|^XDG_CONFIG_HOME|^NODE_EXTRA_CA_CERTS|^CLOUDSDK_CONFIG|^GOOGLE_APPLICATION_CREDENTIALS|^AWS_CA_BUNDLE)$/;
/**
 * The variables of one kind. A relative path means "from where the session is" and its reader is somewhere else, so it is
 * made absolute; `lost` names the ones for which that is not possible.
 */
function variablesOf(kind, env, cwd) {
    const found = {};
    const lost = [];
    for (const name of Object.keys(env).sort()) {
        const value = env[name];
        if (value === undefined || serverEnvKind(name) !== kind)
            continue;
        if (!IS_PATH.test(name) || value === '' || path.isAbsolute(value))
            found[name] = value;
        else if (cwd === null)
            lost.push(name);
        else
            found[name] = path.resolve(cwd, value);
    }
    return { found, lost };
}
/** What a session declares for the LLM child of its own calls, and the names of what it cannot. */
export function childEnvFor(env, cwd) {
    const { found, lost } = variablesOf('child', env, cwd);
    return { env: found, dropped: lost };
}
/** The settings a shared server runs with, or null when one is a relative path and nobody knows from where. */
export function serverEnvFor(env, cwd) {
    const { found, lost } = variablesOf('identity', env, cwd);
    return lost.length > 0 ? null : found;
}
/** The whole environment of a shared server. */
export const spawnEnvFor = (env, serverEnv) => ({ ...serverEnv, ...variablesOf('passthrough', env, null).found });
export const validChildEnv = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([name, v]) => serverEnvKind(name) === 'child' && typeof v === 'string' && !v.includes('\0'));
/** The names a connection says it could not pass on: each once, and none that it did pass on. */
export const validChildEnvMissing = (value, env) => Array.isArray(value) && new Set(value).size === value.length
    && value.every((name) => typeof name === 'string' && serverEnvKind(name) === 'child' && !Object.hasOwn(env, name));
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
/** Which code is in a dist folder: a checkout and an installed copy have the same version number, and so do two builds. */
export function distFingerprint(distDir) {
    const names = fs.readdirSync(distDir).filter((name) => name.endsWith('.js')).sort();
    return sha256(JSON.stringify(names.map((name) => [name, digestOf(path.join(distDir, name))])));
}
/** A server asks every minute whether its code is still the same: a file whose state is the same is not read again. */
function digestOf(file) {
    const { ino, size, mtimeNs, ctimeNs } = fs.statSync(file, { bigint: true });
    const state = [file, ino, size, mtimeNs, ctimeNs].join();
    if (!digests.has(state))
        digests.set(state, sha256(fs.readFileSync(file)));
    return digests.get(state);
}
const digests = new Map();
/** Equal for sessions that may share a server, and only for them. */
export function sharedServerIdentity({ version, fingerprint, serverEnv }) {
    const env = Object.keys(serverEnv).sort().map((name) => [name, serverEnv[name]]);
    return sha256(JSON.stringify({ v: version, f: fingerprint, env }));
}
/**
 * The socket of a shared server, or null when the version cannot be part of a file name or the path does not fit a unix
 * socket (Node would cut it). Eight digits of the identity are in the name; the whole one is compared in the hello.
 */
export function sharedSocketPathIn(indexDir, version, identity, maxBytes = MAX_UNIX_SOCKET_PATH_BYTES) {
    if (!/^[0-9A-Za-z.+-]{1,32}$/.test(version))
        return null;
    const file = path.join(indexDir, `mb-shared-${version}-${identity.slice(0, 8)}.sock`);
    return Buffer.byteLength(file) <= maxBytes ? file : null;
}
/** The file with a server's pid. Who has it as a lock has the name of the socket, for as long as it serves. */
export const sharedPidPath = (socketPath) => socketPath.replace(/\.sock$/, '.pid');
/** The lock of the relay that starts a server. */
export const sharedLockPath = (socketPath) => socketPath.replace(/\.sock$/, '.lock');
/** Marks a shared server on its command line: a pid from a file is checked before it gets a signal. */
export const sharedServerArg = (identity) => `--mb-shared=${identity.slice(0, 8)}`;
