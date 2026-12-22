import { callHaiku, parseJsonResponse } from './llm.js';
import { classifyLlmError, LlmCallError } from './llm-error-class.js';
import { boundedCount } from './cli-args.js';
import { insertFact } from './fact-db.js';
import { generateEmbedding } from './embeddings.js';
import { classifyAndLinkFacts } from './ontology-classifier.js';
import { factRejectReason, factKrRejectReason, normalizeCategory } from './fact-validity.js';
import { secretRejectReason } from './secret-scan.js';
import { canonicalizeProject } from './project-canon.js';
import { resolveRepoRoots } from './project-family.js';
import { ClaimLostError, claimSession, SessionExcludedError } from './extraction-claim.js';
import { isExcludedProjectPath } from './pending-extraction.js';
import { isSessionExcluded } from './session-exclusion.js';
import { head, messageOf, sentenceKey } from './text.js';
export const EXTRACTION_SYSTEM_PROMPT = `You are an expert at extracting long-term facts from conversations.

## Rules
- 1 fact = 1 sentence (concise)
- Ignore trivial exchanges (greetings, "yes", "thanks")
- Code snippets are NOT facts - extract only decisions/patterns
- Credentials are NOT facts - never copy an API key, token, password or any other
  secret value into a fact (that a credential exists, or where it is kept, can be one)
- No duplicate facts within the same batch
- Prefer durable facts (decisions, conventions, constraints, lessons) over
  session-ephemeral details ("user is currently editing file X" is NOT a fact)
- The session's environment is NOT a fact: where the project folder is, that it
  is a git repository, which branch is checked out
- Capture problem→solution lessons as "pattern"
  (e.g., "X error in this project is caused by Y and fixed by Z")

## scope determination
- project: specific files/paths/DB/API/framework/business logic
- global: coding style, language/response format, common tool usage

## Output format (JSON array)
[
  {
    "fact": "<one English sentence stating the fact>",
    "fact_kr": "<the same sentence in natural Korean>",
    "category": "decision",
    "scope_type": "project",
    "confidence": 0.9
  }
]
(This shows the shape only. Write real sentences in "fact" and "fact_kr" — never copy the bracketed text.)

## fact_kr rules
- Natural Korean translation of "fact"
- Keep technical terms (API/tool/framework names, file paths, commands) in English

## category choices
- decision: architecture/technology decisions
- preference: user preferences
- pattern: repeated patterns
- knowledge: project knowledge
- constraint: constraints

## confidence criteria
- 0.9+: explicit decision/declaration
- 0.7-0.9: inferred from behavior
- Below 0.7: do not extract`;
const TURNS_PER_BATCH = 5; // configurable-ok
const CONFIDENCE_THRESHOLD = 0.7; // configurable-ok
/** Extraction calls for one session, unless MEMORY_BANK_MAX_EXTRACT_CALLS says how many. */
const DEFAULT_CALLS = 12; // configurable-ok
/** Facts one session may store: some for every batch, at least and at most these. */
const FACTS_PER_BATCH = 5; // configurable-ok: the median of what a batch yields
const MIN_FACT_CAP = 20; // configurable-ok
const MAX_FACT_CAP = 60; // configurable-ok
/** With this many batches the best fact of each fills the session's places: what a further call finds could not be stored. */
export const MAX_CALLS = MAX_FACT_CAP;
/** Messages of the harness that stand where a user's would, and commands on their own. */
const NOT_A_QUESTION = /^(<local-command-stdout>|<local-command-caveat>|<command-name>|Caveat:|\/[\w:-]+$)/;
const ACKNOWLEDGEMENT = new RegExp(`^(?:${[
    'ok(?:ay)?|yes|no|y|n|thanks?|thank you|good|nice|great|done|go|proceed|continue',
    '응|넵?|네|예|아니오?|ㅇㅇ|ㅇㅋ|ㄱㄱ|좋아요?|그래|고마워요?|감사(?:합니다|해요)?|해줘|진행해?줘?|계속(?:해줘)?',
].join('|')})[.!~\\s]*$`, 'i');
/** Is a turn worth a model's time? */
export function isSubstantiveExchange(userMessage, assistantMessage) {
    const user = userMessage.trim();
    const answer = assistantMessage.trim();
    if (!user || NOT_A_QUESTION.test(user))
        return false;
    return !(ACKNOWLEDGEMENT.test(user) && answer.length < 200) && !(user.length < 5 && answer.length < 80);
}
/** What the model sees of a long message: its beginning, where a request is stated, and more of its end, where an answer says what came of it. */
const HEAD_CHARS = 500; // configurable-ok: measured against other cuts
const TAIL_CHARS = 1500; // configurable-ok: measured against other cuts
const snippetOf = (message) => (message.length <= HEAD_CHARS + TAIL_CHARS ? message
    : `${head(message, HEAD_CHARS)}\n[…]\n${message.slice(-TAIL_CHARS).replace(/^[\uDC00-\uDFFF]/, '')}`);
export const buildExtractionPrompt = (turns) => turns.map((turn, i) => `### Exchange ${i + 1}\nUser: ${snippetOf(turn.user_message)}\nAssistant: ${snippetOf(turn.assistant_message)}`).join('\n\n');
/** At most `max` of the batches, evenly spread: with two or more the first and the last are among them. */
export function selectSpreadBatches(batches, max) {
    if (batches.length <= max)
        return batches;
    const step = (batches.length - 1) / Math.max(1, max - 1);
    return Array.from({ length: max }, (_, i) => batches[Math.round(i * step)]);
}
/**
 * The batches this run sends, and in `turns` what becomes of the others: a turn that says nothing or is of an excluded
 * folder is done, and one there are no calls for is deferred. What was deferred before comes after what is new.
 */
function chooseBatches(turns, isExcluded) {
    for (const turn of turns) {
        if (isExcluded(turn) || !isSubstantiveExchange(turn.user_message, turn.assistant_message))
            turn.state = 'done';
    }
    const asked = boundedCount(process.env.MEMORY_BANK_MAX_EXTRACT_CALLS?.trim(), DEFAULT_CALLS, Infinity) || DEFAULT_CALLS;
    const calls = Math.min(asked, MAX_CALLS);
    const spare = Math.max(0, calls * TURNS_PER_BATCH - turns.filter((turn) => turn.state === 'new').length);
    for (const turn of turns.filter(({ state }) => state === 'deferred').slice(0, spare))
        turn.state = 'new';
    const pending = turns.filter((turn) => turn.state === 'new');
    const batches = Array.from({ length: Math.ceil(pending.length / TURNS_PER_BATCH) }, (_, i) => pending.slice(i * TURNS_PER_BATCH, (i + 1) * TURNS_PER_BATCH));
    if (asked > MAX_CALLS && batches.length > MAX_CALLS) {
        console.error(`fact-extractor: MEMORY_BANK_MAX_EXTRACT_CALLS=${asked} is above the ceiling — ${MAX_CALLS} of ${batches.length} batches are sent`);
    }
    const chosen = selectSpreadBatches(batches, calls);
    for (const batch of batches)
        if (!chosen.includes(batch))
            for (const turn of batch)
                turn.state = 'deferred';
    return chosen;
}
const count = (losses, reason) => { losses[reason] = (losses[reason] ?? 0) + 1; };
const total = (losses) => Object.values(losses).reduce((sum, n) => sum + n, 0);
export const describeReasons = (losses) => Object.entries(losses).map(([reason, n]) => `${reason}×${n}`).join(',');
const secretIn = (fact) => secretRejectReason(fact.fact) ?? secretRejectReason(fact.fact_kr);
/** The facts of a reply that may be stored. An item that is not one costs only itself; a reply with nothing to read is no answer. */
function factsIn(reply, sources, losses) {
    const answer = parseJsonResponse(reply, 'array');
    const items = [answer].flat();
    const isReadable = (item) => typeof item?.fact === 'string' && item.fact.trim() !== ''
        && Number.isFinite(item.confidence) && typeof item.category === 'string' && typeof item.scope_type === 'string';
    if (items.length > 0 && !items.some(isReadable))
        throw new Error('the reply is not a list of facts');
    return items.flatMap((item) => {
        const invalid = isReadable(item) ? factRejectReason(item) : 'unreadable-item';
        const secret = invalid ? null : secretIn(item);
        if (invalid)
            count(losses.invalid, invalid);
        if (secret)
            count(losses.secrets, secret);
        if (invalid || secret || item.confidence < CONFIDENCE_THRESHOLD)
            return [];
        const { category, known } = normalizeCategory(item.category);
        if (!known)
            losses.unknownCategories++;
        return [{ ...item, category, fact_kr: factKrRejectReason(item.fact_kr) ? undefined : item.fact_kr, sources }];
    });
}
/** Ask about each batch. A batch the provider refuses is lost and counted; any other failure ends the run. */
async function askAbout(batches, claim, losses) {
    const found = [];
    for (const batch of batches) {
        claim.renew();
        let reply;
        try {
            reply = await callHaiku(EXTRACTION_SYSTEM_PROMPT, buildExtractionPrompt(batch));
        }
        catch (error) {
            if (classifyLlmError(error) !== 'deterministic')
                throw new LlmCallError(error);
            losses.refusedBatches++;
            console.error(`fact-extractor: a batch was refused and is dropped (${messageOf(error)})`);
            continue;
        }
        found.push(factsIn(reply, batch.map((turn) => turn.id), losses));
        // Nothing can be lost of a batch without facts, whatever becomes of the others: it need not be sent again.
        if (found.at(-1).length === 0)
            for (const turn of batch)
                turn.state = 'done';
    }
    return found;
}
/** The same for two sentences that differ only in case, white space and what they end with. */
export const normalizeFactText = (fact) => sentenceKey(fact.replace(/[\s.!。]+$/, ''));
/** A decision that was stated again belongs to the turns that stated it last: facts are ordered in time by their sources. */
function withoutRepeats(found) {
    const last = new Map(found.flat().map((fact) => [normalizeFactText(fact.fact), fact]));
    return found.map((facts) => facts.filter((fact) => last.get(normalizeFactText(fact.fact)) === fact));
}
export const sessionFactCap = (batches) => Math.min(MAX_FACT_CAP, Math.max(MIN_FACT_CAP, FACTS_PER_BATCH * batches));
/**
 * At most `cap` facts, in the order they were found: the best of every batch, then the second best of each, and so on.
 * Where places run out in the middle of a round, the surer facts go first, and of equal ones the later batch's.
 */
export function selectFactsAcrossBatches(found, cap) {
    const ranked = found.flatMap((facts, batch) => [...facts].sort((a, b) => b.confidence - a.confidence).map((fact, rank) => ({ fact, rank, batch })));
    ranked.sort((a, b) => a.rank - b.rank || b.fact.confidence - a.fact.confidence || b.batch - a.batch);
    const kept = new Set(ranked.slice(0, cap).map(({ fact }) => fact));
    return found.flat().filter((fact) => kept.has(fact));
}
/** Where a session's project facts belong: a linked worktree is gone one day, so they go to its repository, unless that one is excluded. */
export function extractionScopeProject(project) {
    const [, repository] = resolveRepoRoots(project); // [own root, main root] for a linked worktree, one root for others
    return !repository || isExcludedProjectPath(repository) ? project : repository;
}
/** The folder most of the turns were in, of equal ones the last. */
function mainFolder(turns) {
    const count = new Map();
    for (const { cwd } of [...turns].reverse())
        if (cwd)
            count.set(cwd, (count.get(cwd) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
}
/** Store the facts, all of them and with them the completion of the claim, or nothing. Then they get their place in the ontology. */
export async function saveExtractedFacts(db, facts, project, sourceExchangeIds, codingAgent, claim) {
    const embedded = [];
    for (const fact of facts.filter((found) => !secretIn(found))) {
        claim?.renew();
        embedded.push({ fact, embedding: await generateEmbedding(fact.fact), embeddingKr: fact.fact_kr ? await generateEmbedding(fact.fact_kr) : null });
    }
    const saved = db.transaction(() => {
        const ids = embedded.map(({ fact, embedding, embeddingKr }) => insertFact(db, {
            fact: fact.fact, category: fact.category, scope_type: fact.scope_type, scope_project: fact.scope_type === 'project' ? project : null,
            source_exchange_ids: fact.sources ?? sourceExchangeIds, embedding, coding_agent: codingAgent, fact_kr: fact.fact_kr ?? null, embedding_kr: embeddingKr,
        }));
        claim?.complete(ids.length);
        return ids;
    }).immediate();
    try {
        if (saved.length > 0)
            await classifyAndLinkFacts(db, saved.map((factId, i) => ({ factId, embedding: embedded[i].embedding })));
    }
    catch (error) {
        console.error(`fact-extractor: ${saved.length} fact(s) are stored but not classified: ${messageOf(error)}`);
    }
    return saved;
}
export function classifyExtractionFailure(error) {
    if (error instanceof ClaimLostError)
        return 'handoff';
    return error instanceof LlmCallError ? 'provider_transient' : 'internal';
}
/**
 * Extract what is new in a session. Throws when that fails; the session's row in the log then says when it is tried
 * again (extraction-claim.ts). `project` is where the session ended, for turns that do not say where they were.
 */
export async function runFactExtraction(db, sessionId, project, codingAgent, { claimVariant = 'hook' } = {}) {
    const skip = (skipped) => ({ extracted: 0, saved: 0, skipped });
    let claim;
    try {
        if (isSessionExcluded(db, sessionId, { recover: true }))
            return skip('excluded_marker');
        claim = claimSession(db, sessionId, claimVariant);
    }
    catch (error) {
        console.error(`extraction: session ${sessionId} — claim failed, nothing was asked: ${messageOf(error)}`);
        return skip('claim_error');
    }
    if (typeof claim === 'string')
        return skip(claim);
    const { turns, complete, renew } = claim;
    const losses = { refusedBatches: 0, secrets: {}, invalid: {}, unknownCategories: 0 };
    try {
        let unsaid;
        /** Where a turn was. One that does not say it was where the session ended, or else where its project is. */
        const folderOf = ({ cwd }) => cwd ?? (unsaid ??= project || canonicalizeProject(db, turns[0].project));
        const excluded = new Set([...new Set(turns.map(folderOf))].filter((folder) => isExcludedProjectPath(folder)));
        const isExcluded = (turn) => excluded.has(folderOf(turn));
        const own = turns.filter((turn) => !isExcluded(turn));
        const scope = extractionScopeProject(mainFolder(own) ?? folderOf({ cwd: null }));
        const batches = chooseBatches(turns, isExcluded);
        const found = withoutRepeats(await askAbout(batches, claim, losses));
        const facts = selectFactsAcrossBatches(found, sessionFactCap(batches.length));
        const saved = await saveExtractedFacts(db, facts, scope, [], codingAgent || turns[0].coding_agent || undefined, {
            renew, complete: (n) => complete(facts.length, n, losses.refusedBatches),
        });
        const truncated = found.flat().length - facts.length;
        if (truncated + losses.refusedBatches + losses.unknownCategories + total(losses.secrets) + total(losses.invalid) > 0) {
            console.error(`fact-extractor: session ${sessionId} — ${facts.length} fact(s) of ${batches.length} batch(es); ${truncated} over the cap, `
                + `${losses.refusedBatches} batch(es) refused, ${losses.unknownCategories} category name(s) unknown (stored as knowledge), `
                + `dropped: ${describeReasons({ ...losses.invalid, ...losses.secrets }) || 'none'}`);
        }
        return {
            extracted: facts.length, saved: saved.length,
            ...(truncated > 0 ? { truncated } : {}),
            ...(total(losses.secrets) > 0 ? { rejectedSecrets: total(losses.secrets) } : {}),
            ...(total(losses.invalid) > 0 ? { rejectedInvalid: losses.invalid } : {}),
            ...(scope !== project ? { scopeProject: scope } : {}),
            ...(own.length === 0 ? { skipped: 'excluded_project' } : {}),
        };
    }
    catch (error) {
        try {
            const excluded = error instanceof SessionExcludedError || isSessionExcluded(db, sessionId);
            const kind = classifyExtractionFailure(error);
            if (excluded || kind === 'provider_transient')
                claim.release();
            else if (kind === 'internal')
                console.error(`extraction: session ${sessionId} — attempt ${claim.fail()} failed: ${messageOf(error)}`);
            if (excluded)
                return skip('excluded_marker');
        }
        catch (unwritten) {
            // The claim then ends with its lease, and counts as an attempt.
            console.error(`extraction: session ${sessionId} — what became of it could not be written down: ${messageOf(unwritten)}`);
        }
        throw error;
    }
}
