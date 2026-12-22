/**
 * Several versions of this plugin run at the same time: an update leaves the processes that are there as they are. Which
 * one is older, and how the old and the new keep out of each other's way.
 */
/** Which version comes first: 1.9.0 < 1.10.0-beta.2 < 1.10.0-beta.10 < 1.10.0. A part that is missing is 0. */
export declare function compareVersions(a: string, b: string): number;
/**
 * Why the sync that holds the lock has to make way, or null. `text`: what it wrote into the lock - versions up to
 * 1.4.3 wrote their pid alone.
 */
export declare function syncHolderMustEnd(text: string, ageMs: number, myVersion: string): string | null;
/**
 * The bytes a unix socket path can have. Node cuts a longer one off without a word and uses the name that is left, which
 * may be another program's, so whoever makes such a path looks here first; so does native/inject-client/src/daemon.rs.
 */
export declare const MAX_UNIX_SOCKET_PATH_BYTES: number;
/**
 * The socket on which prompts are answered, or null when every name is too long: each hook then computes the block itself.
 * Every version has one of its own, so that a hook talks to the code it belongs to. Nor could a new server take over the
 * socket of an old one, which removes the file by its name when it ends. The name without a version is for a path that has
 * no room for it, and for a version that is none.
 */
export declare function injectSocketPathIn(indexDir: string, version: string | null, maxBytes?: number): string | null;
