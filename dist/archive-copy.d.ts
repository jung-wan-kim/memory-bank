export interface Archived {
    file: string;
    /** What the source and the archived file were when the one had all that the other has. */
    source: string;
    archived: string;
    /** What the archived file was before something was appended to it here. */
    before: string;
    copied: boolean;
}
/**
 * Bring what a conversation file holds into the archive, at `wanted` or, when that is taken, under the next free name:
 *  - the archive has the same and maybe more: nothing is done;
 *  - the source goes on where the archived one ends: what it has more is copied;
 *  - they differ, from the first bytes on or later: both are kept, for nobody can tell which of them will be asked for.
 * Times say nothing here: a compressor sets its own, and disks round them. A copy is made when it is found there:
 * versions before this one know of no lock and may have put one of theirs in its place.
 */
export declare function archiveConversation(source: string, wanted: string, taken?: ReadonlySet<string>, tries?: number): Promise<Archived>;
