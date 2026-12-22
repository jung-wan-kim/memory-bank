import type Database from 'better-sqlite3';
import { initDatabase } from './db.js';
import { EMBEDDING_VERSION, generateEmbedding } from './embeddings.js';
import { exchangeProjectKeys } from './project-canon.js';
import { head } from './text.js';
import { embeddingToVecBlob, getVecQuant, l2DistanceToSimilarity, normalizeVecDistance, vecParamSql } from './vectors.js';

export interface RepeatMatch {
  exchangeId: string;
  project: string;
  timestamp: string;
  userMessage: string;
  assistantSummary: string;
  similarity: number;
  archivePath: string;
  lineStart: number;
  lineEnd: number;
}

/**
 * Turns whose question was like this one, the most similar first. The search itself is limited to the project and to
 * vectors of the current model: filtered afterwards, nearer turns of other projects would leave none of its own.
 * Every id it is limited to has to be one in the vector table: with one that is not, sqlite-vec finds nothing at all.
 * `embedding` and `db`: those the caller has at hand; a database given here stays open.
 */
export async function detectRepeat(
  prompt: string,
  project: string | null,
  limit = 3,
  threshold = 0.82,
  { embedding, db: given }: { embedding?: number[]; db?: Database.Database } = {},
): Promise<RepeatMatch[]> {
  const vector = embedding ?? await generateEmbedding(prompt, 'query');
  const db = given ?? initDatabase();
  try {
    const quant = getVecQuant(db, 'vec_exchanges');
    const rows = db.prepare(`
      WITH near AS (
        SELECT id, distance FROM vec_exchanges WHERE embedding MATCH ${vecParamSql(quant)} AND k = :limit AND id IN (
          SELECT e.id FROM exchanges e JOIN vec_exchanges_rowids v ON v.id = e.id
          WHERE e.embedding_version = :version AND (:keys IS NULL OR e.project IN (SELECT value FROM json_each(:keys))))
      )
      SELECT e.id, e.project, e.timestamp, e.user_message, e.assistant_message, e.archive_path, e.line_start, e.line_end, near.distance
      FROM near JOIN exchanges e ON e.id = near.id ORDER BY near.distance, e.id`).all(embeddingToVecBlob(vector, quant), {
      limit, version: EMBEDDING_VERSION, keys: project ? JSON.stringify(exchangeProjectKeys(project)) : null,
    }) as Array<Record<string, string> & { distance: number; line_start: number; line_end: number }>;
    return rows.map((row) => ({
      exchangeId: row.id, project: row.project, timestamp: row.timestamp, userMessage: head(row.user_message, 200),
      assistantSummary: head(row.assistant_message.split('\n').filter((line) => line.trim().length > 10).slice(0, 3).join('\n'), 300),
      similarity: l2DistanceToSimilarity(normalizeVecDistance(row.distance, quant)),
      archivePath: row.archive_path, lineStart: row.line_start, lineEnd: row.line_end,
    })).filter(({ similarity }) => similarity >= threshold);
  } finally {
    if (!given) db.close();
  }
}

export function formatRepeatContext(matches: RepeatMatch[]): string {
  if (matches.length === 0) return '';
  return ['🔄 비슷한 질문을 이전에 하신 적이 있습니다:', ...matches.flatMap((m) => [
    `\n[${m.timestamp.slice(0, 10)}, ${Math.round(m.similarity * 100)}% 유사] "${m.userMessage.trim()}..."`,
    `→ ${m.assistantSummary.trim()}`,
    `  (Lines ${m.lineStart}-${m.lineEnd} in ${m.archivePath})`,
  ])].join('\n');
}
