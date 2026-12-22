import path from 'node:path';

/**
 * Several versions of this plugin run at the same time: an update leaves the processes that are there as they are. Which
 * one is older, and how the old and the new keep out of each other's way.
 */

/** Which version comes first: 1.9.0 < 1.10.0-beta.2 < 1.10.0-beta.10 < 1.10.0. A part that is missing is 0. */
export function compareVersions(a: string, b: string): number {
  const [[x, xStage], [y, yStage]] = [a, b].map((version) => {
    const [, numbers, stage] = /^v?([\d.]*)-?([^+]*)/.exec(version)!;
    // Texts sort like their numbers when those are of one length. The release itself has the last text of all.
    return [numbers.split('.').map(Number), stage ? stage.replace(/\d+/g, (n) => n.padStart(20, '0')) : '~'] as const;
  });
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [ours, theirs] = [x[i] ?? 0, y[i] ?? 0];
    if (ours !== theirs) return ours < theirs ? -1 : 1;
  }
  return xStage === yStage ? 0 : xStage < yStage ? -1 : 1;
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
 * The bytes a unix socket path can have. Node cuts a longer one off without a word and uses the name that is left, which
 * may be another program's, so whoever makes such a path looks here first; so does native/inject-client/src/daemon.rs.
 */
export const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'linux' ? 107 : 103;

/**
 * The socket on which prompts are answered, or null when every name is too long: each hook then computes the block itself.
 * Every version has one of its own, so that a hook talks to the code it belongs to. Nor could a new server take over the
 * socket of an old one, which removes the file by its name when it ends. The name without a version is for a path that has
 * no room for it, and for a version that is none.
 */
export function injectSocketPathIn(indexDir: string, version: string | null, maxBytes = MAX_UNIX_SOCKET_PATH_BYTES): string | null {
  const names = [/^[0-9A-Za-z.+-]{1,32}$/.test(version ?? '') ? `inject-daemon-${version}.sock` : '', 'inject-daemon.sock'];
  const paths = names.filter(Boolean).map((name) => path.join(indexDir, name));
  return paths.find((file) => Buffer.byteLength(file) <= maxBytes) ?? null;
}
