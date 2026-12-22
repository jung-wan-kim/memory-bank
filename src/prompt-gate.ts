/**
 * Which prompts are worth a search, and what of them to search for.
 *
 * The prompt hook also runs for text the harness submits by itself: notices of background tasks, slash commands,
 * messages of other sessions. Nobody asks anything there, and facts shown there are not shown again when the question
 * comes.
 */
export const MIN_PROMPT_CHARS = 20; // configurable-ok: the established limit

/** How a prompt begins that is machine output to its end. */
const MACHINE_PREFIXES = [
  ['<task-notification>', 'task-notification'],
  ['<local-command-', 'local-command'],
  ['<cross-session-message', 'cross-session'],
  ['<teammate-message', 'teammate-message'],
  ['<system-reminder>', 'system-reminder'], // one that is not closed: the closed ones are taken off first
] as const;

export type SkipReason = 'empty' | 'short' | 'slash-command' | typeof MACHINE_PREFIXES[number][1];
export type InjectionQuery = { query: string; reason: null } | { query: null; reason: SkipReason };

const LEADING_REMINDERS = /^(?:<system-reminder>[\s\S]*?<\/system-reminder>\s*)+/;
const COMMAND_ARGUMENTS = /<command-args>([\s\S]*?)<\/command-args>/;

/** The text to search for, or why there is none. An expanded slash command is asked about by its arguments. */
export function injectionQuery(prompt: string | null | undefined): InjectionQuery {
  const skip = (reason: SkipReason): InjectionQuery => ({ query: null, reason });
  const given = (prompt ?? '').trim();
  if (!given) return skip('empty');
  const text = given.replace(LEADING_REMINDERS, '');
  if (!text) return skip('system-reminder');
  const machine = MACHINE_PREFIXES.find(([prefix]) => text.startsWith(prefix));
  if (machine) return skip(machine[1]);
  const isCommand = /^<command-(?:message|name)>/.test(text);
  const query = isCommand ? (COMMAND_ARGUMENTS.exec(text)?.[1] ?? '').trim() : text;
  if (!query) return skip('slash-command');
  return query.length < MIN_PROMPT_CHARS ? skip('short') : { query, reason: null };
}
