import { oneLine } from './text.js';
import type { FactCategory } from './types.js';

/**
 * What must not be stored as a fact or as a name in the ontology: what a prompt left behind. A model that finds nothing
 * to say repeats the form it was given, and what it repeats was once shown in every session. Refused is only what can
 * be nothing else: an unusual category is odd, but its fact is a real one.
 */
export const VALID_SCOPE_TYPES: ReadonlySet<string> = new Set(['global', 'project']);

/** Words of the templates, and what is one edit away from them. */
const PLACEHOLDERS = new Set([
  'concise statement', 'fact', 'fact text', 'the fact', 'fact in english', 'one sentence', 'statement',
  'domain', 'domain name', 'category', 'category name', 'name', 'existing or new', 'existing or new domain name', 'existing or new category name',
  'new domain', 'new category', 'new domain name', 'new category name', 'final sentence for merge/replace', 'final sentence',
]);
/** An example that reads like a fact comes back as one. These were in the prompt of the extraction, which now shows a form. */
const PROMPT_EXAMPLES = new Set(['user uses riverpod for state management', '사용자는 상태 관리에 riverpod을 사용한다']);

const withoutEnd = (text: string): string => oneLine(text).replace(/[.:;,!?…]+$/, '').trim();
const words = (text: string): string => withoutEnd(text).toLowerCase();

function placeholderReason(text: string): string | null {
  if (text.trim() === '') return 'empty';
  if (/^[\p{P}\p{S}\s]+$/u.test(text)) return 'punctuation-only';
  if (PLACEHOLDERS.has(words(text))) return 'template-placeholder';
  return /^\s*[\[<{][^\]>}]{0,80}[\]>}]\s*$/.test(text) ? 'bracket-placeholder' : null;
}
/** No name has the signs of a template in it. */
const nameReason = (name: string): string | null => placeholderReason(name) ?? (/[|<>{}\[\]]/.test(name) ? 'template-syntax' : null);

/**
 * Sentences that say where the project of the session is, that it is a git repository or which branch it is on. Every
 * session is told these, so every session gave them back. A sentence with anything else in it is not one of them.
 */
const SESSION_ENVIRONMENT = (() => {
  const place = String.raw`[~/][^\s,;]*`;
  const branch = String.raw`(?:the )?[\w./-]+ branch`;
  const owner = String.raw`(?:the |this |(?:the )?user'?s )?`;
  const project = String.raw`(?:project|repository|repo|codebase)(?: repository)?`;
  const works = String.raw`(?:the )?user (?:is(?: currently)? working|works)`;
  return [
    String.raw`${owner}${project} is located (?:at|in|under) ${place}`,
    String.raw`${owner}(?:[\w.-]+ )?${project} is a git repo(?:sitory)?(?: (?:located )?(?:at|in) ${place})?(?: on ${branch})?`,
    String.raw`${owner}(?:[\w.-]+ )?${project} is(?: currently)? on ${branch}`,
    String.raw`${works} (?:in|with|on|within) (?:a |an |the )?(?:[\w.-]+ )?(?:git )?${project}(?: called ['"][^'"]+['"])? (?:located )?(?:at|in) ${place}(?: on ${branch})?`,
    String.raw`${works} (?:in|within|from) (?:the )?${place}(?: directory)?(?:,? which is a git repo(?:sitory)?)?(?: on ${branch})?`,
    String.raw`(?:the )?user is(?: currently)? on ${branch}(?: of (?:the|this|their) (?:repository|repo|project))?`,
  ].map((sentence) => new RegExp(`^${sentence}$`, 'i'));
})();

/** Why a text must not be the sentence of a fact, or null. */
export function factTextRejectReason(text: unknown): string | null {
  if (typeof text !== 'string') return 'fact-not-string';
  const reason = placeholderReason(text);
  return reason && `fact-${reason}`;
}

/** Why a text must not be the Korean sentence of a fact, or null. A fact need not have one. */
export function factKrRejectReason(text: unknown): string | null {
  if (text === undefined || text === null) return null;
  return factTextRejectReason(text) ?? (PROMPT_EXAMPLES.has(words(text as string)) ? 'fact-prompt-example' : null);
}

/**
 * Why this must not be stored as a new fact, or null. Examples and the environment are refused only here: some are
 * stored already, and to refuse them in an update too would stop every merge with one of those.
 */
export function factRejectReason({ fact, category, scope_type }: { fact: unknown; category: unknown; scope_type: unknown }): string | null {
  const reason = factTextRejectReason(fact);
  if (reason) return reason;
  if (PROMPT_EXAMPLES.has(words(fact as string))) return 'fact-prompt-example';
  if (SESSION_ENVIRONMENT.some((sentence) => sentence.test(withoutEnd(fact as string)))) return 'fact-session-environment';
  if (typeof category !== 'string') return 'category-not-string';
  const ofCategory = nameReason(category);
  if (ofCategory) return `category-${ofCategory}`;
  return VALID_SCOPE_TYPES.has(scope_type as string) ? null : 'invalid-scope';
}

/** Why a name must not be that of a domain or a category of the ontology, or null. */
export function ontologyNameRejectReason(name: unknown): string | null {
  if (typeof name !== 'string') return 'not-string';
  return nameReason(name) ?? (/^existing or new\b/i.test(name.trim()) ? 'template-placeholder' : null);
}

/** The five categories, each with other names that models gave: a search by category knows only the five. */
const NAMES: Record<FactCategory, string[]> = {
  decision: ['decision', 'decisions'],
  preference: ['preference', 'preferences'],
  pattern: ['pattern', 'patterns', 'convention', 'conventions', 'process', 'solution', 'bugfix', 'bug fix'],
  knowledge: ['knowledge', 'project', 'project knowledge', 'configuration', 'feature', 'architecture'],
  constraint: ['constraint', 'constraints', 'requirement', 'requirements'],
};
const CATEGORY_OF = new Map(Object.entries(NAMES).flatMap(([category, names]) => names.map((name) => [name, category as FactCategory] as const)));

/** The category a name stands for. One nobody knows is knowledge, and `known` false: the fact is kept. */
export function normalizeCategory(name: string): { category: FactCategory; known: boolean } {
  const category = CATEGORY_OF.get(oneLine(name).toLowerCase());
  return { category: category ?? 'knowledge', known: category !== undefined };
}

/** The category that is printed for a stored fact: one of the five, whatever an older version or another program stored. */
export const categoryLabel = (category: unknown): FactCategory =>
  (typeof category === 'string' ? normalizeCategory(category).category : 'knowledge');
