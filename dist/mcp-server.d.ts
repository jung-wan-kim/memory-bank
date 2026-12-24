#!/usr/bin/env node
import { Relay, type Shared } from './relay.js';
import { type SharedMode } from './shared-mode.js';
import { LastingSession, onLines } from './wrapper-core.js';
export { compatibleNodeFor } from './node-abi.js';
export { npmLock, npmThatGoesOn } from './npm.js';
export { INSTALL_DIR, packageAt } from './proc.js';
export { answersWithinMs, relayTimes } from './relay.js';
export { positiveMs } from './shared-protocol.js';
export { Supervisor } from './supervisor.js';
export { LastingSession, onLines };
export declare const modeOfThisSession: () => SharedMode;
/** Pass the session on to the shared server, with what is this session's alone. */
export declare function joinSharedServer(mode: Shared, session: LastingSession, ended: (code: number) => void): Relay;
