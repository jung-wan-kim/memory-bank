import { type HookInput } from './inject-protocol.js';
/**
 * The block of a prompt that no daemon answers (`reason`), computed in the hook's own process: `script` is that hook,
 * `print` hands a block to the host and says whether it got there. The host drops the output of a hook that takes too
 * long and lets it write nothing any more, so what cannot be finished in time is not begun, and what is not finished
 * is given up while there is time to say so.
 */
export declare function computeHere(input: HookInput, reason: string, script: string, print: (block: string) => Promise<boolean>): Promise<void>;
