/**
 * Copy a file to a path that does not exist yet - where the file system can, by sharing the blocks of the source
 * until one of the two changes: nothing is read or written. A session of 356 MB is copied to the archive every
 * time it has grown by a turn: 173 ms and 356 MB on the disk as a copy, 7 ms as a clone.
 *
 * Node does this on Linux (COPYFILE_FICLONE: Btrfs, XFS). On macOS it ignores the flag, so the system's `cp -c`
 * is asked, which falls back to a copy by itself on a volume that cannot clone. For the programs that write the
 * archive (sync, index) - the MCP server starts no processes and does not load this module.
 */
export declare function cloneFile(from: string, to: string): void;
