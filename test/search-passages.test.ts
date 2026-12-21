import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every query has the same vector and a turn is as near as its question says ("near" / "far"): what the words
// of a query do to the ranking is then visible.
vi.mock('../src/embeddings.js', async (orig) => {
  const { QUERY_VECTOR, vecAt } = await import('./helpers/search-seed.js');
  return {
    ...(await orig<typeof import('../src/embeddings.js')>()),
    initEmbeddings: vi.fn(async () => {}),
    generateEmbedding: vi.fn(async () => QUERY_VECTOR),
    generateExchangeEmbedding: vi.fn(async (user: string) => vecAt(/near/.test(user) ? 0.2 : 1.2)),
  };
});

import { initDatabase, insertExchange } from '../src/db.js';
import { indexExchanges } from '../src/index-exchanges.js';
import { parseConversation } from '../src/parser.js';
import {
  closestToConcepts, formatMultiConceptResults, formatResults, getSearchDb, multiConceptResultsToJson, searchConversationsDetailed,
  searchMultipleConcepts, searchResultsToJson,
} from '../src/search.js';
import { readConversationRange } from '../src/show.js';
import { vecAt } from './helpers/search-seed.js';

let dir: string;
const before = process.env.MEMORY_BANK_DB_PATH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-search-passages-'));
  process.env.MEMORY_BANK_DB_PATH = path.join(dir, 'db.sqlite');
});
afterEach(() => {
  try { getSearchDb().close(); } catch { /* not opened */ }
  if (before === undefined) delete process.env.MEMORY_BANK_DB_PATH; else process.env.MEMORY_BANK_DB_PATH = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const FILLER = Array.from({ length: 200 }, (_, i) => `Step ${i} went as planned and needs no comment.`).join('\n');
type Message = ['user' | 'assistant', string];

/** Write a transcript and index it. */
async function talk(name: string, messages: Message[], { project = 'p', day = '2026-10-01' } = {}): Promise<string> {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, messages.map(([role, content]) =>
    `${JSON.stringify({ type: role, timestamp: `${day}T00:00:00.000Z`, message: { role, content } })}\n`).join(''));
  const db = initDatabase();
  try {
    await indexExchanges(db, await parseConversation(file, project, file));
  } finally {
    db.close();
  }
  return file;
}
const names = (results: Array<{ exchange: { archivePath: string } }>) => results.map((r) => path.basename(r.exchange.archivePath, '.jsonl'));

describe('the default search', () => {
  it('finds an answer far beyond the start of a long turn, shows it, and says where to read it', async () => {
    await talk('near', [['user', 'near: how is the weather'], ['assistant', 'Sunny.']]);
    const file = await talk('long', [
      ['user', 'far: please look into the outage'], ['assistant', 'I will look.'], ['assistant', FILLER],
      ['assistant', 'The outage came from a quokka that bit through the cable.'],
    ]);
    const { results, meta } = await searchConversationsDetailed('quokka cable', { limit: 5 });
    expect(names(results)).toEqual(['long', 'near']);
    expect(results[0]).toMatchObject({ matchedBy: 'both', readLine: 4 });
    expect(results[0].passages).toEqual([
      expect.objectContaining({ role: 'assistant', line: 4, text: 'The outage came from a quokka that bit through the cable.' }),
    ]);

    const text = await formatResults(results, meta);
    expect(text.split('\n').slice(0, 7)).toEqual([
      'Found 2 relevant conversations:',
      '',
      expect.stringMatching(/^1\. \[p, 2026-10-01\] - \d+% match \(semantic \+ keyword\)$/),
      '   "far: please look into the outage"',
      '   L4: The outage came from a quokka that bit through the cable.',
      `   Lines 4-4 in ${file} (whole turn: 1-4)`,
      '',
    ]);

    // The place the result names is the one that holds the answer.
    const [, start, end, at] = text.match(/Lines (\d+)-(\d+) in (\S+)/)!;
    expect(await readConversationRange(at, { startLine: Number(start), endLine: Number(end), locale: 'en-US' })).toContain('quokka that bit');
  });

  it('a Korean word is found with another particle, and across a missing space', async () => {
    await talk('cause', [['user', 'far: 왜 안 되지'], ['assistant', '권한설정이 풀려 있어서 실패했습니다.']]);
    await talk('other', [['user', 'near: 점심'], ['assistant', '국수를 먹었습니다.']]);
    const { results } = await searchConversationsDetailed('권한 설정을', { limit: 2 });
    expect(names(results)).toEqual(['cause', 'other']);
  });

  it('shows the start of the answer of a turn that was found by its meaning alone', async () => {
    await talk('meaning', [['user', 'near: what about lunch'], ['assistant', 'Noodles at noon.']]);
    const { results, meta } = await searchConversationsDetailed('quokka', { limit: 1 });
    expect(results[0]).toMatchObject({ matchedBy: 'vector', readLine: 2 });
    expect(await formatResults(results, meta)).toContain('L2: Noodles at noon.');
  });

  it('a date range is searched as thoroughly as everything', async () => {
    const db = initDatabase();
    db.transaction(() => {
      for (let i = 0; i < 400; i++) {
        insertExchange(db, {
          id: `new-${i}`, project: 'p', timestamp: '2026-11-01T00:00:00.000Z', userMessage: `near quokka ${i}`, assistantMessage: 'quokka',
          archivePath: `/new/${i}.jsonl`, lineStart: 1, lineEnd: 2,
        }, vecAt(0.1 + i / 10_000));
      }
    })();
    db.close();
    await talk('old', [['user', 'far: long ago'], ['assistant', `${'So many other words. '.repeat(8)}A quokka.`]], { day: '2026-01-05' });
    const { results } = await searchConversationsDetailed('quokka', { limit: 5, after: '2026-01-01', before: '2026-02-01' });
    expect(names(results)).toEqual(['old']);
  });

  it('the same text in several conversations is one result, the newest', async () => {
    for (const day of ['2026-10-02', '2026-10-04', '2026-10-03']) {
      await talk(day, [['user', 'near: run the quokka check'], ['assistant', 'Done.']], { day });
    }
    await talk('else', [['user', 'near: run the quokka check'], ['assistant', 'It failed.']]);
    const { results, meta } = await searchConversationsDetailed('quokka check', { limit: 10 });
    expect(names(results).sort()).toEqual(['2026-10-04', 'else']);
    expect(meta.folded).toBe(2);
    // The one-pass modes list what their pass found.
    expect((await searchConversationsDetailed('quokka check', { limit: 10, mode: 'text' })).results).toHaveLength(4);
  });

  it('names the project: its turns come before equal ones of another', async () => {
    await talk('there', [['user', 'near: is the push blocked'], ['assistant', 'Yes, the hook blocks it.']], { project: '-Users-me-fde-reader' });
    await talk('here', [['user', 'near: is the push blocked?'], ['assistant', 'Yes, the hook blocks it.']], { project: '-Users-me-fde-maker' });
    const { results } = await searchConversationsDetailed('fde-maker push blocked', { limit: 2 });
    expect(names(results)).toEqual(['here', 'there']);
  });

  it('turns that are not cut into passages yet are found by their words all the same', async () => {
    await talk('cut', [['user', 'near: weather'], ['assistant', 'Sunny.']]);
    const db = initDatabase();
    insertExchange(db, {
      id: 'older', project: 'p', timestamp: '2026-10-01T00:00:00.000Z', userMessage: 'far: outage', assistantMessage: `${FILLER} a quokka`,
      archivePath: '/older.jsonl', lineStart: 5, lineEnd: 9,
    }, vecAt(1.4));
    db.close();
    const { results, meta } = await searchConversationsDetailed('quokka', { limit: 2 });
    expect(names(results)).toEqual(['older', 'cut']);
    expect(results[0].readLine).toBeNull(); // no line is known: the whole turn is named, as before
    expect(await formatResults(results, meta)).toMatch(/assistant: .*a quokka\n {3}Lines 5-9 in \/older\.jsonl\n/);
  });

  it('machine noise is found when it is asked for', async () => {
    const db = initDatabase();
    insertExchange(db, {
      id: 'warm', project: 'p', timestamp: '2026-10-01T00:00:00.000Z', userMessage: 'Warmup', assistantMessage: 'quokka ready',
      archivePath: '/warm.jsonl', lineStart: 1, lineEnd: 2, isSidechain: true,
    }, vecAt(1.4), undefined, []);
    db.close();
    expect((await searchConversationsDetailed('quokka', {})).results).toEqual([]);
    expect(names((await searchConversationsDetailed('quokka', { include_noise: true })).results)).toEqual(['warm']);
  });

  it('a query without a letter or digit, and an empty index, give an answer', async () => {
    initDatabase().close();
    expect((await searchConversationsDetailed('quokka', {})).results).toEqual([]);
    getSearchDb().close();
    await talk('a', [['user', 'near'], ['assistant', 'Sunny. >>> ok']]);
    expect(names((await searchConversationsDetailed('>>>', {})).results)).toEqual(['a']);
  });

  it('spends one budget over all results: many long matches do not make a long answer', async () => {
    for (let i = 0; i < 12; i++) {
      await talk(`t${i}`, [['user', `near: quokka ${i}`], ['assistant', `quokka number ${i} is in the cable. `.repeat(200)]]);
    }
    const { results, meta } = await searchConversationsDetailed('quokka cable', { limit: 10 });
    expect(results).toHaveLength(10);
    const text = await formatResults(results, meta);
    const shown = text.split('\n').filter((l) => /^ {3}L\d+: /.test(l)).join('').length;
    expect(shown).toBeLessThan(3000);
    expect(shown).toBeGreaterThan(1500);
  });

  it('json: the passages with their lines, the line to read, and messages clipped as before', async () => {
    await talk('long', [['user', 'far: outage'], ['assistant', `${FILLER}\n\nA quokka bit the cable.`]]);
    const { results, meta } = await searchConversationsDetailed('quokka', { limit: 1 });
    const { results: [hit], hint } = JSON.parse(searchResultsToJson(results, meta, 'both'));
    expect(hit).toMatchObject({ matchedBy: 'both', readLine: 2, exchange: { lineStart: 1, lineEnd: 2 } });
    expect(hit.passages).toEqual([{ role: 'assistant', line: 2, text: expect.stringContaining('A quokka bit the cable.') }]);
    expect(hit.exchange.assistantMessage.length).toBeLessThanOrEqual(501);
    expect(hint).toMatch(/readLine/);
  });
});

describe('several concepts', () => {
  beforeEach(async () => {
    await talk('one-turn', [['user', 'far: outage'], ['assistant', 'The quokka bit the cable.']]);
    await talk('spread', [['user', 'far: who did it'], ['assistant', 'A quokka.'], ['user', 'far: what is broken'], ['assistant', 'The cable.']]);
    await talk('in-name', [['user', 'far: who did it'], ['assistant', 'A quokka again.']], { project: '-Users-me-cable' });
    await talk('half', [['user', 'far: who did it'], ['assistant', 'The quokka, for sure.']]);
  });

  it('every word in one turn first, then every word in the conversation or its project', async () => {
    const results = await searchMultipleConcepts(['quokka', 'cable'], { limit: 10 });
    const by = Object.fromEntries(results.map((r) => [path.basename(r.exchange.archivePath, '.jsonl'), r.matchedBy]));
    expect(by).toMatchObject({ 'one-turn': 'keyword', spread: 'conversation', 'in-name': 'conversation' });
    expect(names(results)[0]).toBe('one-turn');
    expect(by.half === undefined || by.half === 'semantic').toBe(true);
    const text = await formatMultiConceptResults(results, ['quokka', 'cable']);
    expect(text).toContain('every word in one exchange');
    expect(text).toContain('every word in the conversation');
  });

  it('the closest others are listed apart, and only as many as are missing', async () => {
    const concepts = ['quokka', 'gearbox'];
    const results = await searchMultipleConcepts(concepts, { limit: 3 });
    const closest = await closestToConcepts(concepts, { limit: 3 }, results);
    expect(results.length + closest.length).toBeLessThanOrEqual(3);
    const listed = [...names(results), ...names(closest)];
    expect(new Set(listed).size).toBe(listed.length);
    expect(await closestToConcepts(concepts, { limit: results.length }, results)).toEqual([]);

    if (closest.length > 0) {
      expect(await formatMultiConceptResults(results, concepts, closest)).toContain('Closest other conversations (not every concept is in them):');
      expect(JSON.parse(multiConceptResultsToJson(results, concepts, closest)).closest).toHaveLength(closest.length);
    }
    expect(JSON.parse(multiConceptResultsToJson(results, concepts))).not.toHaveProperty('closest');
  });

  it('says that nothing matches every concept before it lists the closest', async () => {
    const db = initDatabase();
    db.prepare('DELETE FROM vec_exchanges').run(); // no semantic match for any of them
    db.close();
    const concepts = ['quokka', 'gearbox'];
    const results = await searchMultipleConcepts(concepts, { limit: 5 });
    expect(results).toEqual([]);
    const text = await formatMultiConceptResults(results, concepts, await closestToConcepts(concepts, { limit: 5 }, results));
    expect(text).toMatch(/^No conversations found matching all concepts: quokka, gearbox\n\nClosest other conversations/);
    expect(text).toMatch(/\n1\. \[/);
  });
});
