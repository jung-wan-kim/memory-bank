/**
 * Asking the model about many facts at once: which part of its reply is about which fact, and what to do when that
 * cannot be told. Nothing here knows the database or the model.
 */

/** An item of a reply that names a domain and a category. */
export interface Named { domain: string; category: string; [more: string]: unknown }

const isObject = (item: unknown): item is Record<string, unknown> => typeof item === 'object' && item !== null;
const isName = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
const isNamed = (item: unknown): item is Named => isObject(item) && isName(item.domain) && isName(item.category);

/** The number an item carries: an integer, or one written as a string. */
function numberOf(item: unknown): number | null {
  const value = isObject(item) ? item.index : null;
  if (Number.isInteger(value)) return value as number;
  return typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : null;
}

/**
 * The item for each of `count` facts, undefined for a fact without one, or null when the numbers cannot be trusted.
 * They are when every number from 0 (as asked for) or from 1 is there exactly once. With one missing or repeated any
 * item may be shifted, and a fact would get what was said of its neighbour. One fact needs no number.
 */
export function matchReply(reply: unknown[], count: number): Array<Named | undefined> | null {
  const usable = (item: unknown): Named | undefined => (isNamed(item) ? item : undefined);
  if (count === 1) {
    const objects = reply.filter(isObject);
    return [objects.length === 1 ? usable(objects[0]) : undefined];
  }
  const byNumber = new Map(reply.map((item) => [numberOf(item), item]));
  const first = [0, 1].find((start) => reply.length === count && Array.from({ length: count }, (_, i) => start + i).every((n) => byNumber.has(n)));
  if (first !== undefined) return Array.from({ length: count }, (_, i) => usable(byNumber.get(first + i)));
  return reply.some(isNamed) ? null : new Array<undefined>(count).fill(undefined);
}

/**
 * Ask about all of `facts`, and again about parts of them as far as needed: in two halves after a reply that cannot
 * be matched, one by one after a second one or when the model refuses, since one fact can make it refuse them all.
 * That is at most n + 3 calls for n facts, however the model answers. `settle` is called once for each fact that got an
 * answer, or a refusal of its own. After a call that failed nothing more is asked: the other facts are left out.
 */
export async function askInParts<Fact>(
  facts: Fact[],
  ask: (part: Fact[]) => Promise<unknown[] | 'refused' | 'unreachable'>,
  settle: (fact: Fact, answer: Named | 'refused' | undefined) => void | Promise<void>,
  again = false,
): Promise<boolean> {
  const reply = await ask(facts);
  if (reply === 'unreachable') return false;
  const answers = reply === 'refused' ? null : matchReply(reply, facts.length);
  if (answers || facts.length === 1) {
    for (const [i, fact] of facts.entries()) await settle(fact, answers ? answers[i] : 'refused');
    return true;
  }
  const half = Math.ceil(facts.length / 2);
  const parts = again || reply === 'refused' ? facts.map((fact) => [fact]) : [facts.slice(0, half), facts.slice(half)];
  for (const part of parts) if (!await askInParts(part, ask, settle, true)) return false;
  return true;
}
