#!/usr/bin/env node
/**
 * Translate the facts that have no Korean sentence, 20 to a model call.
 *
 *   [TRANSLATE_CONCURRENCY=5] node scripts/translate-facts.mjs
 */
import { numbered, saveTranslations, TRANSLATION_PROMPT, untranslatedFacts } from '../dist/fact-translation.js';
import { callHaiku } from '../dist/llm.js';
import { ensureColumns } from '../dist/sql.js';
import { messageOf } from '../dist/text.js';
import { numberSetting, withRepairDb } from './lib/repair.mjs';

const BATCH = 20;
const workers = numberSetting('TRANSLATE_CONCURRENCY', process.env.TRANSLATE_CONCURRENCY, { fallback: 5, min: 1, max: 20 });

await withRepairDb('translate-facts', null, { write: true }, async (db) => {
  ensureColumns(db, 'facts', { fact_kr: 'TEXT' });
  const facts = untranslatedFacts(db);
  console.log(`Found ${facts.length} untranslated facts`);
  if (facts.length === 0) return console.log('All facts already translated');

  const batches = Array.from({ length: Math.ceil(facts.length / BATCH) }, (_, i) => facts.slice(i * BATCH, (i + 1) * BATCH));
  const waiting = batches.entries(); // one queue: each worker takes the next
  let done = 0;
  const work = async () => {
    for (const [i, batch] of waiting) {
      try {
        const saved = saveTranslations(db, batch, await callHaiku(TRANSLATION_PROMPT, numbered(batch), 4096));
        if (saved === null) console.error(`Batch ${i + 1}: no JSON object in result`);
        else console.log(`Translated batch ${i + 1}/${batches.length} (${saved} facts) [done ${++done}/${batches.length}]`);
      } catch (error) {
        console.error(`Batch ${i + 1} failed:`, messageOf(error));
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, work));
  console.log(`Done. Remaining untranslated: ${untranslatedFacts(db).length}`);
});
