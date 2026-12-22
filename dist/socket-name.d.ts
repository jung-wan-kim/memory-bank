import type net from 'node:net';
export interface NameKeeper {
    /** Take the name when no other server answers on it, or take it back when it is gone. */
    look(): Promise<void>;
    /** Whether a client that connects to the name reaches this server. */
    owning(): boolean;
    close(): Promise<void>;
}
/** Keeps `server` listening on `socket` as long as no other server does. `onBound`: each time it has begun to. */
export declare function keepName(server: net.Server, socket: string, onBound: () => void): NameKeeper;
/** Remove the sockets and locks that killed daemons of other versions left in `folder`. Returns how many sockets. */
export declare function removeLeftovers(folder: string, own: string): Promise<number>;
