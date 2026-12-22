/**
 * Whose fault a failed model call is. A request that would be refused again is given up, everything else is tried again
 * later: to take an outage for a fault of the request loses what the request was about.
 */
export type LlmErrorClass = 'transient' | 'deterministic' | 'unknown';

/** What an error says, whatever it was that was thrown. */
function textOf(error: unknown): string {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string') return message;
  try { return String(message ?? error); } catch { return 'an error without a message'; }
}

/** The HTTP status of an error: its own, or that of the response it carries. */
export function extractStatus(error: unknown): number | undefined {
  type Status = { status?: unknown; statusCode?: unknown };
  const own = error as (Status & { response?: Status }) | null | undefined;
  return [own?.status, own?.statusCode, own?.response?.status, own?.response?.statusCode].find((s): s is number => Number.isInteger(s));
}

/** The provider call failed, not the code around it. */
export class LlmCallError extends Error {
  override readonly name = 'LlmCallError';
  readonly status: number | undefined;
  constructor(readonly reason: unknown) {
    super(textOf(reason));
    this.status = extractStatus(reason);
  }
}

/** The call ended without a text. Every caller asks for JSON, so this is never an answer. */
export class EmptyLlmResponseError extends Error {
  override readonly name = 'EmptyLlmResponseError';
}

/** The model declined. It would decline the same input again. */
export class LlmRefusalError extends Error {
  override readonly name = 'LlmRefusalError';
  constructor(readonly category: string | null = null) {
    super(`LLM refused the request (stop_reason: refusal${category ? `, category: ${category}` : ''})`);
  }
}

/** A status in a message counts only with a label, and not when it is an amount ("no response code 400 ms after …"). */
const LABELLED_STATUS = new RegExp(String.raw`(?:status(?:\s*code)?\s*[:=]?|\b(?:api|http|request|response|server)\s+(?:error|failure|code)\s*[:=-]?)`
  + String.raw`\s*(\d{3})\b(?!\.\d|\s*(?:m?s|(?:milli)?sec(?:ond)?s?|min(?:ute)?s?|tokens?|bytes?|[km]i?b)\b)`);
/** Comes with status 400, and is true of every request of the account until somebody pays. */
const ACCOUNT_BLOCKED = /credit balance|billing/;
const OUTAGE = new RegExp('unauthor|forbidden|invalid.*(?:api.?key|access.?token|credential)|time.?out|timed out|etimedout|econn(?:reset|refused)|enotfound'
  + '|epipe|socket hang up|network|fetch failed|stream.*(?:disconnect|closed|ended|aborted)|premature close|overload|temporarily|rate.?limit|quota'
  + '|too many (?:requests|open|connections)|per (?:second|minute|hour|day)|server error|unavailable|bad gateway'
  + String.raw`|native cli binary for \S+ not found`); // an install without the platform's binary: deps-heal.ts is getting it
const REQUEST_REJECTED = /too (?:large|long)|context length|maximum.*token|max_?tokens|content.*too|invalid[_ ]?request|bad request|unprocessable/;

export function classifyLlmError(error: unknown): LlmErrorClass {
  let cause = error;
  while (cause instanceof LlmCallError) cause = cause.reason;
  if (cause instanceof EmptyLlmResponseError) return 'transient';
  if (cause instanceof LlmRefusalError) return 'deterministic';
  const text = textOf(cause).toLowerCase();
  const labelled = LABELLED_STATUS.exec(text)?.[1];
  const status = extractStatus(cause) ?? (labelled && Number(labelled));
  if (ACCOUNT_BLOCKED.test(text)) return 'transient';
  if (status) {
    if ([400, 413, 422].includes(status)) return 'deterministic';
    return [401, 403, 404, 429].includes(status) || status >= 500 ? 'transient' : 'unknown';
  }
  if (OUTAGE.test(text)) return 'transient';
  return REQUEST_REJECTED.test(text) ? 'deterministic' : 'unknown';
}

export const isTransientLlmError = (error: unknown): boolean => classifyLlmError(error) === 'transient';
