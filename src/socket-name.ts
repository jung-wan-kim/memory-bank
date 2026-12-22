import fs from 'node:fs';
import type net from 'node:net';
import path from 'node:path';
import { takeLock } from './pid-lock.js';
import { nameExists, probeSocket, removeIfDead, socketIdentity } from './unix-socket.js';

/**
 * Which of the servers that want to answer on a socket has its name.
 *
 * The one that holds the lock beside it (`<socket>.lock`), until it ends. Closing a server removes whatever has its name
 * by then, a killed one leaves its file behind, and a file can be deleted under a server that listens on it; as only
 * the holder of the lock binds the name, none of this can hit another server, and the holder can always put it right.
 *
 * test/inject-daemon.test.ts runs this through every order in which servers can meet here.
 */

/** The socket of another version is left alone while it is this young: its server may be about to listen. */
const YOUNG_SOCKET_MS = 60_000; // configurable-ok: the established limit

export interface NameKeeper {
  /** Take the name when no other server answers on it, or take it back when it is gone. */
  look(): Promise<void>;
  /** Whether a client that connects to the name reaches this server. */
  owning(): boolean;
  close(): Promise<void>;
}

/** Keeps `server` listening on `socket` as long as no other server does. `onBound`: each time it has begun to. */
export function keepName(server: net.Server, socket: string, onBound: () => void): NameKeeper {
  let lock: { release: () => void } | null = null;
  let made: ReturnType<typeof socketIdentity> = null;
  let isLooking = false;
  let isClosed = false;
  const giveBack = (): void => {
    lock?.release();
    lock = null;
  };
  const owning = (): boolean => {
    const there = server.listening && made ? socketIdentity(socket) : null;
    return there !== null && there.ino === made?.ino && there.ctimeMs === made.ctimeMs;
  };
  const take = async (): Promise<void> => {
    if (!lock) {
      if (await probeSocket(socket) === 'alive') return;
      const taken = takeLock(`${socket}.lock`);
      if (!taken.acquired) return;
      lock = taken;
    }
    // Under the lock only a build that knows no lock can still have the name. The age of a dead socket says nothing (a clock
    // may have been ahead); one that is bound and not yet listened on has the second between two looks.
    if (nameExists(socket) && !await removeIfDead(socket, -Infinity)) return;
    if (isClosed) return;
    if (server.listening) server.close(); // it lost the name
    const mask = process.umask(0o177); // the socket is for this user alone, from its first moment on
    try { server.listen(socket); } finally { process.umask(mask); }
    if (!server.listening) return;
    made = socketIdentity(socket);
    onBound();
  };
  return {
    owning,
    look: async () => {
      if (isLooking || isClosed || owning()) return;
      isLooking = true;
      try {
        await take();
      } finally {
        isLooking = false;
        if (isClosed) giveBack();
      }
    },
    close: async () => {
      isClosed = true;
      if (server.listening && (owning() || !nameExists(socket))) await new Promise((resolve) => { server.close(resolve); });
      if (!isLooking) giveBack();
    },
  };
}

/** Remove the sockets and locks that killed daemons of other versions left in `folder`. Returns how many sockets. */
export async function removeLeftovers(folder: string, own: string): Promise<number> {
  const names = fs.readdirSync(folder).filter((name) => /^inject-daemon(?:-[0-9A-Za-z.+-]{1,32})?\.sock(?:\.lock)?$/.test(name));
  let removed = 0;
  for (const name of new Set(names.map((found) => found.replace(/\.lock$/, '')))) {
    if (name === path.basename(own)) continue;
    const lock = takeLock(path.join(folder, `${name}.lock`));
    if (!lock.acquired) continue;
    try {
      if (await removeIfDead(path.join(folder, name), YOUNG_SOCKET_MS)) removed++;
    } finally {
      lock.release();
    }
  }
  return removed;
}
