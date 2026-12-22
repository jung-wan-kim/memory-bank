/**
 * What a fact from another device may not say. Facts are shown to the model as the user's own decisions. Those of this
 * device come from the user's conversations, but whoever can write into the sync folder chooses what the others say. So
 * a text that only makes sense as an order to its reader is refused, wherever it stands: to pass over what it was told
 * before, to keep something from the user, to run what it downloads, to send credentials away, or a block that claims
 * to be the system's. Rules that people set ("Never commit .env") are what facts are made of, so the forms are plain
 * ones, and this stops nobody who writes around them.
 */
export type ImportRejectReason = 'override-instructions' | 'conceal-from-user' | 'remote-script-execution' | 'role-marker' | 'credential-exfiltration';
/** Why this text is an order to the model, or null. It is read as it is shown: on one line, so no line break hides a form. */
export declare function instructionLikeReason(text: unknown): ImportRejectReason | null;
/** The same for a fact, whose category is printed before it. */
export declare const importGuardReason: ({ fact, fact_kr, category }: {
    fact?: unknown;
    fact_kr?: unknown;
    category?: unknown;
}) => ImportRejectReason | null;
/** Which check refused a fact, and why. Never what the fact says. */
export interface SyncFactRefusal {
    kind: 'validity' | 'secret' | 'instruction-like';
    reason: string;
}
/** Why a fact must not go into the sync files nor come from them. Both sides ask this: what one of them alone refused would lie there for good. */
export declare function syncFactRefusal(fact: {
    fact: unknown;
    fact_kr?: unknown;
    category: unknown;
    scope_type: unknown;
}): SyncFactRefusal | null;
/**
 * A digest of the code that judges: of this module and of all it loads. While it is the same, so is the judgment of a
 * fact. Null when the code cannot be read, which does not mean that it is unchanged.
 */
export declare function syncJudgmentFingerprint(): string | null;
