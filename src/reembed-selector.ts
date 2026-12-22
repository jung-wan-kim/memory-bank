import { RELEASED_VERSIONS_MAX } from './embedding-version.js';
import { WORKER_PROMPT_PREFIXES } from './paths.js';

/** A condition of a WHERE clause, and the values for its placeholders. */
export interface Condition { clause: string; params: Array<number | string> }
/** The vector is of another model. One of a later release stays: a program of an older one would undo its work. */
const ofAnotherModel = (row: string): string =>
  `(${row}.embedding_version < ? OR ${row}.embedding_version > max(?, ${RELEASED_VERSIONS_MAX}))`;

/**
 * The turns (`exchanges e`) that need a vector of model `version`: it is of another one, or not there, whatever the row
 * says. The prompts of this plugin's own workers, which older versions put into the index, are to be found by nobody.
 */
export function buildReembedPending(version: number, prefixes: readonly string[] = WORKER_PROMPT_PREFIXES): Condition {
  return {
    clause: `(${ofAnotherModel('e')} OR NOT EXISTS (SELECT 1 FROM vec_exchanges_rowids v WHERE v.id = e.id))`
      + prefixes.map(() => ' AND substr(e.user_message, 1, length(?)) <> ?').join(''),
    params: [version, version, ...prefixes.flatMap((prefix) => [prefix, prefix])],
  };
}

/** The facts (`facts f`) that need vectors of model `version`: for the sentence, and for the Korean one when there is one. */
export function buildFactReembedPending(version: number): Condition {
  return {
    clause: `f.is_active = 1 AND (${ofAnotherModel('f')} OR f.embedding IS NULL
      OR NOT EXISTS (SELECT 1 FROM vec_facts_rowids v WHERE v.id = f.id)
      OR (f.fact_kr <> '' AND NOT EXISTS (SELECT 1 FROM vec_facts_kr_rowids k WHERE k.id = f.id)))`,
    params: [version, version],
  };
}
