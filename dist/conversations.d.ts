export interface ConversationListing {
    /** The project is the folder directly under the root. A compressed file is listed under its plain name. */
    files: Array<{
        project: string;
        path: string;
    }>;
    /** Folders that could not be looked into: what is in them is not known, which is not the same as gone. */
    unreadable: Array<{
        path: string;
        error: string;
    }>;
    excluded: string[];
}
/**
 * The conversation files under a root - the projects folder of an agent, or the archive, which has the same shape:
 * `<project>/<name>.jsonl`, and at any depth under `<project>/<session>/subagents/` the ones of its sub-agents. The
 * `journal.jsonl` a workflow keeps next to its agents' files is no conversation.
 *
 * Everything that looks for conversations looks here, so that what is archived, indexed, verified and rebuilt is the
 * same set of files. A root that does not exist holds nothing.
 */
export declare function listConversations(root: string, excludedProjects?: readonly string[]): ConversationListing;
