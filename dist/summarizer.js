import { query } from '@anthropic-ai/claude-agent-sdk';
import { SUMMARIZER_CONTEXT_MARKER } from './conversation-guard.js';
import { noteSdkFailure } from './deps-heal.js';
import { DEFAULT_LLM_MODEL, ISOLATED_QUERY_OPTIONS, llmWorkdir } from './llm.js';
import { classifyLlmError } from './llm-error-class.js';
import { clip, messageOf } from './text.js';
/** The model reads so much in one call; more than that is refused every time. */
const TEXT_CHARS_MAX = 150_000; // configurable-ok
/** The turns as the model gets them. When they are too long together, each message is cut to its share. */
export function formatConversationText(turns) {
    const chars = turns.reduce((sum, turn) => sum + turn.userMessage.length + turn.assistantMessage.length, 0);
    const share = chars > TEXT_CHARS_MAX ? Math.floor(TEXT_CHARS_MAX / (2 * turns.length)) : Infinity;
    return turns.map((turn) => `User: ${clip(turn.userMessage, share)}\n\nAgent: ${clip(turn.assistantMessage, share)}`).join('\n\n---\n\n');
}
const wholePrompt = (turns) => `${SUMMARIZER_CONTEXT_MARKER}.

Please write a concise, factual summary of this conversation. Output ONLY the summary - no preamble. Claude will see this summary when searching previous conversations for useful memories and information.

Summarize what happened in 2-4 sentences. Be factual and specific. Output in <summary></summary> tags.

Include:
- What was built/changed/discussed (be specific)
- Key technical decisions or approaches
- Problems solved or current state

Exclude:
- Apologies, meta-commentary, or your questions
- Raw logs or debug output
- Generic descriptions - focus on what makes THIS conversation unique

Good:
<summary>Built JWT authentication for React app with refresh tokens and protected routes. Fixed token expiration bug by implementing refresh-during-request logic.</summary>

Bad:
<summary>I apologize. The conversation discussed authentication and various approaches were considered...</summary>

${formatConversationText(turns)}`;
const partPrompt = (turns) => `${SUMMARIZER_CONTEXT_MARKER}.

Please write a concise summary of this part of a conversation in 2-3 sentences. What happened, what was built/discussed. Use <summary></summary> tags.

${formatConversationText(turns)}

Example: <summary>Implemented HID keyboard functionality for ESP32. Hit Bluetooth controller initialization error, fixed by adjusting memory allocation.</summary>`;
const synthesisPrompt = (summaries) => `${SUMMARIZER_CONTEXT_MARKER}.

Please write a concise, factual summary that synthesizes these part-summaries into one cohesive paragraph. Focus on what was accomplished and any notable technical decisions or challenges. Output in <summary></summary> tags. Claude will see this summary when searching previous conversations for useful memories and information.

Part summaries:
${summaries.map((summary, i) => `${i + 1}. ${summary}`).join('\n')}

Good:
<summary>Built conversation search system with JavaScript, sqlite-vec, and local embeddings. Implemented hierarchical summarization for long conversations. System archives conversations permanently and provides semantic search via CLI.</summary>

Bad:
<summary>This conversation synthesizes several topics discussed across multiple parts...</summary>

Your summary (max 200 words):`;
/** The model declined to summarize this text, and will do so again. */
class RefusedError extends Error {
}
/** The answer was longer than a setting allows. That is no fault of this text, so it is not given up. */
class CutOffError extends Error {
}
/**
 * Written as the summary of a conversation that the model declines to summarize: without a file it would be asked again
 * by every sync. Any other failure throws and leaves nothing, so that the conversation is tried again.
 */
export const REFUSED_SUMMARY = '[No summary: the model declined to summarize this conversation.]';
/** The settings for the endpoint of the model. The environment it is given replaces the one it would inherit. */
function modelEnv() {
    const { MEMORY_BANK_API_BASE_URL: baseUrl, MEMORY_BANK_API_TOKEN: token, MEMORY_BANK_API_TIMEOUT_MS: timeoutMs } = process.env;
    if (!baseUrl && !token && !timeoutMs)
        return undefined;
    return {
        ...process.env,
        ...(baseUrl && { ANTHROPIC_BASE_URL: baseUrl }),
        ...(token && { ANTHROPIC_AUTH_TOKEN: token }),
        ...(timeoutMs && { API_TIMEOUT_MS: timeoutMs }),
    };
}
/** What the model answers. A turn that failed has the text of the error where the answer would be: it is thrown. */
async function answerTo(prompt, useFallback = false) {
    const fallback = process.env.MEMORY_BANK_API_MODEL_FALLBACK || 'sonnet';
    const model = useFallback ? fallback : process.env.MEMORY_BANK_API_MODEL || DEFAULT_LLM_MODEL;
    let refused = false;
    let cutOff = false;
    for await (const message of query({
        prompt,
        options: {
            model,
            env: modelEnv(),
            cwd: llmWorkdir(), // its own transcripts are kept out of the index by this folder
            ...ISOLATED_QUERY_OPTIONS,
            systemPrompt: 'Write concise, factual summaries. Output ONLY the summary - no preamble, no "Here is", no "I will". Your output will be indexed directly.',
        },
    })) {
        if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback')
            refused = true;
        if (message.type === 'assistant' && message.error === 'max_output_tokens')
            cutOff = true;
        if (message.type !== 'result')
            continue;
        const answer = String(message.result ?? '');
        const detail = answer.slice(0, 300);
        if (refused || message.stop_reason === 'refusal')
            throw new RefusedError(`Summary refused: ${detail}`);
        if (!message.is_error)
            return answer;
        if (cutOff || message.stop_reason === 'max_tokens')
            throw new CutOffError(`Summary call cut off at the output token cap: ${detail}`);
        if (!answer.includes('API Error') || !answer.includes('thinking.budget_tokens')) {
            throw new Error(`Summary call failed (${message.stop_reason ?? message.subtype}): ${detail}`);
        }
        if (useFallback)
            throw new Error(`Summary call failed (${model} thinking budget): ${detail}`);
        console.error(`    ${model} hit thinking budget error, retrying with ${fallback}`);
        return answerTo(prompt, true);
    }
    throw new Error('Summary call ended without a result');
}
async function summaryFor(prompt) {
    let answer;
    try {
        answer = await answerTo(prompt);
    }
    catch (error) {
        noteSdkFailure(error, 'memory-bank summarizer');
        throw error;
    }
    const summary = (/<summary>(.*?)<\/summary>/s.exec(answer)?.[1] ?? answer).trim();
    if (!summary)
        throw new Error('Summary call returned no summary text');
    return summary;
}
const TURNS_AT_ONCE = 15;
const TURNS_IN_PART = 8;
/** The summary of a conversation. Throws when there is none now but may be one later. */
export async function summarizeConversation(turns) {
    const isShort = turns.length === 1 && (formatConversationText(turns).length < 100 || turns[0].userMessage.trim() === '/exit');
    if (turns.length === 0 || isShort)
        return 'Trivial conversation with no substantive content.';
    if (turns.length > TURNS_AT_ONCE)
        return summarizeInParts(turns);
    try {
        return await summaryFor(wholePrompt(turns));
    }
    catch (error) {
        if (error instanceof RefusedError)
            return REFUSED_SUMMARY;
        throw error;
    }
}
/**
 * Part by part, and then the parts together. A part that is refused or rejected (a 400: malformed, too long) would be
 * so again, and is left out. Any other failure would meet the next part as well, and so probably does a second
 * rejection with nothing in between: then it ends there, for a summary of the parts so far would stay for good.
 */
async function summarizeInParts(turns) {
    const parts = Array.from({ length: Math.ceil(turns.length / TURNS_IN_PART) }, (_, i) => turns.slice(i * TURNS_IN_PART, (i + 1) * TURNS_IN_PART));
    const summaries = [];
    let refused = 0;
    let rejectedInARow = 0;
    for (const part of parts) {
        try {
            summaries.push(await summaryFor(partPrompt(part)));
            rejectedInARow = 0;
        }
        catch (error) {
            const isRefused = error instanceof RefusedError;
            if (isRefused)
                refused++;
            else if (error instanceof CutOffError || classifyLlmError(error) !== 'deterministic' || ++rejectedInARow > 1)
                throw error;
            console.error(`  A part of the conversation was ${isRefused ? 'refused' : 'rejected'} and is left out of its summary`);
        }
    }
    if (refused === parts.length)
        return REFUSED_SUMMARY;
    if (summaries.length === 0)
        throw new Error(`Summary failed: all ${parts.length} chunks were refused or rejected`);
    try {
        return await summaryFor(synthesisPrompt(summaries));
    }
    catch (error) {
        console.error(`  The parts of the summary were not made into one: ${messageOf(error)}`);
        return summaries.join(' ');
    }
}
