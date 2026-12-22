import { type NameKeeper } from './socket-name.js';
/** This version's socket, or null when no name for it is short enough for a socket. */
export declare const injectSocketPath: () => string | null;
/** Start answering prompt hooks from this process, or stand by for the server that does. It keeps no process alive. */
export declare function startInjectDaemon(): Pick<NameKeeper, 'owning' | 'close'>;
