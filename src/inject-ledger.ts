import fs from 'node:fs';
import path from 'node:path';
import { getIndexDir } from './paths.js';
import type { Fact } from './types.js';

/**
 * What a session has been shown, so that it is not shown again: <index>/state/inject-ledger/<session>.json.
 *
 * Every block that was delivered adds a line, a JSON array of fact ids, each with the key of its sentence behind it.
 * Lines are only added, each in one write: blocks that are delivered at the same time do not lose each other's, and
 * none brings back what a reset has removed. A line that cannot be read is no line. What is lost costs a repetition.
 */
const KEPT_MS = 7 * 24 * 60 * 60 * 1000; // configurable-ok: a ledger is of no use longer than its session

/** Null for a session without an id that can name a file. */
function ledgerOf(sessionId: string | null | undefined): string | null {
  const name = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  return name.length >= 4 ? path.join(getIndexDir(), 'state', 'inject-ledger', `${name}.json`) : null;
}

function keysIn(file: string | null): string[] {
  let text = '';
  try { if (file) text = fs.readFileSync(file, 'utf8'); } catch { /* nothing shown yet */ }
  return text.split('\n').flatMap((line) => {
    try {
      const keys: unknown = JSON.parse(line);
      return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : [];
    } catch {
      return [];
    }
  });
}

export const loadLedger = (sessionId: string | null | undefined): Set<string> => new Set(keysIn(ledgerOf(sessionId)));

/** Tells how the session knows a fact as it is worded now: from a line of its own, from another fact's, or not. */
export function knownTo(sessionId: string | null | undefined): (fact: Fact, sentenceKey: string) => 'fact' | 'sentence' | null {
  const keys = keysIn(ledgerOf(sessionId));
  const all = new Set(keys);
  const lastWording = new Map<string, string>();
  keys.forEach((key, i) => {
    const revised = /^r:\d+:(t:\w+):(.+)$/.exec(key); // builds up to 1.10.0 note a changed sentence like this
    if (revised) lastWording.set(revised[2], revised[1]);
    else if (key.startsWith('t:')) lastWording.set(keys[i - 1], key);
  });
  return (fact, sentenceKey) => {
    const last = lastWording.get(fact.id);
    if (last !== undefined) return last === sentenceKey ? 'fact' : null;
    // An id alone is from before there were sentence keys.
    if (all.has(fact.id) && !fact.content_at && !fact.statement_window) return 'fact';
    return all.has(sentenceKey) ? 'sentence' : null;
  };
}

/** Note what a delivered block showed. The ledger is not read for that, so what the caller has read is not used. */
export function appendLedger(sessionId: string | null | undefined, _read: Set<string>, keys: string[]): void {
  const file = ledgerOf(sessionId);
  if (!file || keys.length === 0) return;
  try {
    const folder = path.dirname(file);
    fs.mkdirSync(folder, { recursive: true });
    if (!fs.existsSync(file)) removeOld(folder);
    fs.appendFileSync(file, `\n${JSON.stringify(keys)}`);
  } catch { /* the facts are shown once more */ }
}

/**
 * Forget what a session was shown: a compaction took it out of the conversation. Returns how many keys there were,
 * null without a usable session id. Throws when the file stays: those facts would not be shown again.
 */
export function resetLedger(sessionId: string | null | undefined): number | null {
  const file = ledgerOf(sessionId);
  if (!file) return null;
  const { size } = loadLedger(sessionId);
  fs.rmSync(file, { force: true });
  return size;
}

function removeOld(folder: string): void {
  for (const name of fs.readdirSync(folder)) {
    const file = path.join(folder, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > KEPT_MS) fs.unlinkSync(file);
    } catch { /* another session removes it */ }
  }
}
