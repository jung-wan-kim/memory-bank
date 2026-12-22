import { createHash } from 'node:crypto';
import { clip, oneLine, sentenceKey } from './text.js';
/** How a fact is shown where many are listed for a model. The hooks load this first thing, so it loads nothing large. */
/** Facts have 140 characters on average and nine of ten have at most 207; search_facts shows them whole. */
export const FACT_CHAR_CAP = 160; // configurable-ok: measured
export const truncateFact = (text) => clip(oneLine(text), FACT_CHAR_CAP);
/** Facts that are shown as the same sentence have the same key: it is stored under several ids, and is to be shown once. */
export const factTextKey = ({ fact }) => `t:${createHash('sha1').update(sentenceKey(truncateFact(fact))).digest('hex').slice(0, 16)}`;
/** The day a sentence was said, or the first and the last that it can have been: a row keeps its age when its sentence changes. */
export function saidOn({ statement_window, content_at, created_at }) {
    const [first, last = first] = (statement_window ?? content_at ?? created_at).split('/').map((time) => time.slice(0, 10));
    return first === last ? first : `${first}–${last}`;
}
