import type Database from 'better-sqlite3';
import { factKrRejectReason } from './fact-validity.js';
import { parseJsonResponse } from './llm.js';
import { secretRejectReason } from './secret-scan.js';

/** Facts with the Korean sentence that a model has made of their sentence. */
export interface Untranslated { id: string; fact: string }

const NO_KOREAN = `is_active = 1 AND trim(coalesce(fact_kr, '')) = ''`;

export const untranslatedFacts = (db: Database.Database): Untranslated[] =>
  db.prepare(`SELECT id, fact FROM facts WHERE ${NO_KOREAN} ORDER BY consolidated_count DESC`).all() as Untranslated[];

export const TRANSLATION_PROMPT = `Translate the following English texts to natural Korean. \
Keep technical terms (API names, tool names, framework names, file paths, CLI commands, variable names) in English. \
Return ONLY a JSON object that maps the number of each text to its translation, for example {"1": "…", "2": "…"}. No markdown wrapper.`;
/**
 * The sentences are asked for by number. A model that leaves one out or joins two would otherwise move every sentence
 * after it to the wrong fact, and nothing in an answer without numbers says so.
 */
export const numbered = (facts: readonly Untranslated[]): string => JSON.stringify(Object.fromEntries(facts.map(({ fact }, i) => [i + 1, fact])));

/** Store the translations of an answer; returns how many, or null when it holds no such object. A fact that has changed since it was asked about gets none. */
export function saveTranslations(db: Database.Database, facts: readonly Untranslated[], answer: string): number | null {
  const translations = parseJsonResponse<Record<string, unknown>>(answer);
  if (!translations || Array.isArray(translations)) return null;
  const sentenceOf = db.prepare('SELECT fact FROM facts WHERE id = ?').pluck();
  const save = db.prepare(`UPDATE facts SET fact_kr = ? WHERE id = ? AND ${NO_KOREAN}`);
  return db.transaction(() => facts.reduce((saved, { id, fact }, i) => {
    const korean = translations[i + 1];
    const refused = typeof korean !== 'string' || factKrRejectReason(korean) || secretRejectReason(korean) || sentenceOf.get(id) !== fact;
    return refused ? saved : saved + save.run(korean, id).changes;
  }, 0)).immediate();
}
