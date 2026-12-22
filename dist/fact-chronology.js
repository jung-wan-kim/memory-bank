/**
 * Which of two facts was said later. A row does not tell: it keeps its age when a merge gives it a later sentence, and
 * a conversation can be read long after it was held. So the turns a fact was drawn from decide, as long as they do.
 */
/** Facts also name what they were drawn from when that is no turn: a note, or another program. Those have no time. */
export const isExchangeId = (source) => /^[0-9a-f]{32}$/.test(source);
/** SQLite writes no time zone and means UTC. */
function momentOf(time) {
    const iso = time.trim().replace(' ', 'T');
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(iso) ? iso : iso + 'Z');
}
function saidWhen(db, fact) {
    if (fact.statement_window) {
        const [first, last] = fact.statement_window.split('/').map(momentOf);
        return { first, last, known: first <= last ? 'turns' : null };
    }
    const stored = momentOf(fact.content_at ?? fact.created_at);
    const byRow = (known) => ({ first: stored, last: stored, known });
    const turns = new Map(db.prepare('SELECT id, timestamp FROM exchanges WHERE id IN (SELECT value FROM json_each(?))')
        .raw().all(JSON.stringify(fact.source_exchange_ids)));
    const lost = fact.source_exchange_ids.some((id) => isExchangeId(id) && !turns.has(id));
    // The turns of a fact from another device were never here. Those of one from this device were, and spoke for something.
    if (turns.size === 0)
        return byRow(lost && !db.prepare('SELECT 1 FROM fact_origins WHERE fact_id = ?').get(fact.id) ? null : 'row');
    const moments = [...turns.values()].map(momentOf);
    if (lost || moments.some(Number.isNaN))
        return byRow(null);
    return { first: moments.reduce((a, b) => Math.min(a, b)), last: moments.reduce((a, b) => Math.max(a, b)), known: 'turns' };
}
function compare(a, x, b, y) {
    const byTurns = x.known === 'turns' || y.known === 'turns';
    const overlap = x.first <= y.last && y.first <= x.last;
    const uncertain = x.known === null || y.known === null || !Number.isFinite(x.first + y.first) || (byTurns && (x.known !== y.known || overlap));
    const isOlder = x.first < y.first || (x.first === y.first && a.id < b.id);
    const { first, last } = isOlder ? y : x;
    return {
        older: isOlder ? a : b, newer: isOlder ? b : a, uncertain,
        window: byTurns && !uncertain ? `${new Date(first).toISOString()}/${new Date(last).toISOString()}` : null,
    };
}
export const orderFacts = (db, a, b) => compare(a, saidWhen(db, a), b, saidWhen(db, b));
/** `fact` and the first of the others that was certainly said earlier or later. */
export function firstOrderedPair(db, fact, others) {
    const said = saidWhen(db, fact);
    for (const { fact: other } of others) {
        const order = compare(fact, said, other, saidWhen(db, other));
        if (!order.uncertain)
            return order;
    }
    return null;
}
/** Note when the sentence a fact has now was said: of the turns it names after a merge, some speak for older ones. */
export function saveStatementWindow(db, id, window) {
    const [first, last] = window.split('/');
    db.prepare('UPDATE facts SET content_at = ?, statement_window = ? WHERE id = ?').run(first === last ? first : null, window, id);
}
/** The sentence a fact has was said again, as late as `time`. */
export function raiseFactContentTime(db, id, time) {
    db.prepare('UPDATE facts SET content_at = :time WHERE id = :id AND julianday(COALESCE(content_at, created_at)) < julianday(:time)').run({ id, time });
}
