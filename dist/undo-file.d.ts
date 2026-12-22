/** What a run changed, for taking it back by hand or with --undo: a header and a line per row. */
type Row = Record<string, unknown>;
/**
 * Make a change that writes its undo file before it touches a row, never over another file and for the owner only.
 * When the change fails the file goes: it would tell of something that has not happened.
 */
export declare function withUndoFile<T>(file: string, change: (write: (header: Row, rows: Row[]) => void) => T): T;
/** Read an undo file that `kind` runs of these versions have written. Throws when it is another file or not whole. */
export declare function readUndoFile<T extends Row>(file: string, kind: string, versions: number[], isRow: (row: T) => boolean): {
    header: Row & {
        applied_at: string;
    };
    rows: T[];
};
export {};
