/**
 * Version drift guard — a plugin update must not leave old-version processes running.
 *
 * Incident (2026-07-14): a v1.3.3 sync-cli wedged for 23h kept the singleton lock,
 * silently starving every newer sync (indexing frozen), while the stale install
 * record kept spawning v1.3.3 into every new session after v1.4.3 shipped.
 *
 * Two enforcement points use this module:
 *  - sync-cli lock: it says which version holds it, so a newer sync ends an older
 *    or wedged one instead of skipping forever (syncHolderMustEnd).
 *  - SessionStart sweep (scripts/version-drift-check.js): detached workers
 *    running from an older versioned plugin dir are terminated. MCP servers are
 *    never swept — killing one breaks a live session's tools; those only rotate
 *    on session restart.
 *
 * The inject daemon socket is also versioned (injectSocketPathIn) — see there.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Numeric dotted-version compare: -1 / 0 / 1. Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10));
  const pb = b.split('.').map((n) => parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0;
    const y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/** A sync takes minutes. One that hung for 23 hours kept every newer one out. */
const WEDGED_AFTER_MS = 6 * 60 * 60 * 1000; // configurable-ok: the established limit

/**
 * Why the sync that holds the lock has to make way, or null. `text`: what it wrote into the lock - versions up to
 * 1.4.3 wrote their pid alone.
 */
export function syncHolderMustEnd(text: string, ageMs: number, myVersion: string): string | null {
  const theirs = /"version":"([^"]+)"/.exec(text)?.[1] ?? '0.0.0';
  if (compareVersions(theirs, myVersion) < 0) return `it runs ${theirs}`;
  return ageMs > WEDGED_AFTER_MS ? 'it has run for hours' : null;
}

/**
 * Detached memory-bank workers running from a versioned plugin cache dir.
 * Deliberately excludes mcp-server / mcp-server-wrapper (owned by live sessions).
 */
const WORKER_RE =
  /plugins\/cache\/memory-bank-dev\/memory-bank\/(\d+(?:\.\d+)*)\/(?:dist\/sync-cli\.js|scripts\/(?:backfill-extract-worker|backfill-ontology-worker|fact-consolidate-worker|fact-extract-worker|reembed-worker)\.js)/;

/**
 * If `command` is a memory-bank detached worker from a version OLDER than
 * `myVersion` (judged by the PATH segment), return that stale version string;
 * otherwise null.
 */
export function staleWorkerVersion(command: string, myVersion: string): string | null {
  const m = WORKER_RE.exec(command);
  if (!m) return null;
  return compareVersions(m[1], myVersion) < 0 ? m[1] : null;
}

const WORKER_DIR_RE =
  /(.*plugins\/cache\/memory-bank-dev\/memory-bank\/\d+(?:\.\d+)*)\/(?:dist\/sync-cli\.js|scripts\/(?:backfill-extract-worker|backfill-ontology-worker|fact-consolidate-worker|fact-extract-worker|reembed-worker)\.js)/;

/**
 * The versioned plugin dir a detached worker runs from, or null when the
 * command is not a memory-bank worker. The sweep judges staleness by the
 * dir's CONTENT version (package.json) — after live-apply an old-named dir
 * carries current code, and a worker spawned from it must not be killed.
 */
export function workerPluginDir(command: string): string | null {
  const m = WORKER_DIR_RE.exec(command);
  return m ? m[1] : null;
}

let ownVersionCache: string | null | undefined;

/**
 * This install's package.json version. Every caller sits one level below the
 * package root (src/*.ts under vitest, dist/*.js, and the esbuild bundle
 * dist/mcp-server.js), so '../package.json' is the root in all three. null
 * when unreadable.
 */
export function ownPackageVersion(): string | null {
  if (ownVersionCache !== undefined) return ownVersionCache;
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const v = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
    ownVersionCache = typeof v === 'string' && v ? v : null;
  } catch {
    ownVersionCache = null;
  }
  return ownVersionCache;
}

/**
 * Longest unix socket path this plugin uses, in bytes: sun_path minus its terminating NUL — 107 on Linux
 * (sun_path[108]), 103 on macOS and the BSDs (sun_path[104]). Node does not refuse a longer path — libuv binds,
 * and connects to, its first bytes: another name, outside the index dir when the directory part alone is too
 * long, shared by every config dir with the same prefix. Rust refuses anything longer than this. So the limit is
 * applied here, before either client or the daemon gets the path (the native client carries the same numbers —
 * native/inject-client/src/paths.rs). Linux keeps its own, larger number: there 104–107 bytes always worked.
 */
export function maxUnixSocketPathBytes(platform: string = process.platform): number {
  return platform === 'linux' ? 107 : 103;
}
export const MAX_UNIX_SOCKET_PATH_BYTES = maxUnixSocketPathBytes();

/**
 * The inject daemon's socket path for one plugin version, or null when no name fits a unix socket.
 *
 * Before v1.7.0 every version shared 'inject-daemon.sock', so a new session's
 * hook client talked to whichever MCP server bound first — after an update
 * that was an OLD server running the old injection logic until every old
 * session ended (2026-10-03: all bound servers were v1.5.0 when v1.7.0 was
 * built). Taking the socket over is not safe either: libuv unlinks a unix
 * socket BY NAME when its server closes, including at process exit, so the old
 * owner would delete the new owner's file on its way out (measured). One
 * socket per version keeps client and daemon on the same code and never
 * touches another version's live socket (a dead file a killed server left
 * behind is removed — inject-daemon.ts removeDeadSockets).
 *
 * The legacy name is kept for an unusable version string, and for a path too
 * long for the versioned name — there a versioned name would fail to bind and
 * leave every prompt on the ~2.3s cold path.
 *
 * null: even the legacy name is too long (a deep MEMORY_BANK_CONFIG_DIR /
 * XDG_CONFIG_HOME, a temp dir). The daemon then stays off and the hook clients
 * compute the block themselves. Until v1.8.0 the legacy name came back
 * unchecked: the server bound the cut-off name, and when a file was already
 * there (a second session, a killed server) it re-tried the bind without a
 * pause — the MCP server never answered `initialize` and held a CPU core,
 * while the hook client connected to whoever listened on the cut-off name.
 */
export function injectSocketPathIn(indexDir: string, version: string | null, maxBytes: number = MAX_UNIX_SOCKET_PATH_BYTES): string | null {
  const fits = (p: string) => Buffer.byteLength(p) <= maxBytes;
  if (version && /^[0-9A-Za-z.+-]{1,32}$/.test(version)) {
    const versioned = path.join(indexDir, `inject-daemon-${version}.sock`);
    if (fits(versioned)) return versioned;
  }
  const legacy = path.join(indexDir, 'inject-daemon.sock');
  return fits(legacy) ? legacy : null;
}
