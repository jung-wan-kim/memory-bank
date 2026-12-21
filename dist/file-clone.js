import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
/** Up to this size an ordinary copy takes no longer than starting a process does. */
const CLONE_FROM_BYTES = 8 * 1024 * 1024; // configurable-ok
/**
 * Copy a file to a path that does not exist yet - where the file system can, by sharing the blocks of the source
 * until one of the two changes: nothing is read or written. A session of 356 MB is copied to the archive every
 * time it has grown by a turn: 173 ms and 356 MB on the disk as a copy, 7 ms as a clone.
 *
 * Node does this on Linux (COPYFILE_FICLONE: Btrfs, XFS). On macOS it ignores the flag, so the system's `cp -c`
 * is asked, which falls back to a copy by itself on a volume that cannot clone. For the programs that write the
 * archive (sync, index) - the MCP server starts no processes and does not load this module.
 */
export function cloneFile(from, to) {
    if (process.platform === 'darwin' && fs.statSync(from).size >= CLONE_FROM_BYTES) {
        try {
            execFileSync('/bin/cp', ['-c', from, to], { stdio: 'ignore', env: {} });
            return;
        }
        catch {
            fs.rmSync(to, { force: true }); // what a failed cp may have left; the ordinary copy says what is wrong
        }
    }
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
}
