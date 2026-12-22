/**
 * Whether a text carries something shaped like a credential. A stored fact is shown again in prompts, search results
 * and the files that go to other devices, so one with a secret in it is refused where facts enter the store and where
 * they leave it. Refused, not rewritten: without its value such a fact says nothing.
 * A provider's prefix or a fixed layout decides most rules, and the value has to look generated, so that a placeholder
 * ("sk_live_xxxxxxxx", "Bearer <token>") passes. Behind a keyword alone ("the token is …") it also has to be long and
 * random-looking, so that names of variables, hyphenated words and commit hashes pass.
 * Not caught: a short or purely alphabetic password, a value with other punctuation than "_-+=", and a token of a
 * provider without a prefix that no keyword announces.
 */
/** Why this text must not be stored: the kind of credential in it, never the credential. Null when there is none. */
export declare function secretRejectReason(text: unknown): string | null;
