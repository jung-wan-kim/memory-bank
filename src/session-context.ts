import path from 'node:path';

/**
 * What a server knows about the session a call belongs to. A shared server serves many sessions, so nothing of this
 * comes from its own process: the session's process says it when it connects.
 */
export interface SessionContext {
  /** Null when the session could not read its working directory (it was removed). */
  readonly cwd: string | null;
  /** The session's settings for the LLM child of its calls. None when this process is the session's own: the child inherits it. */
  readonly childEnv?: Readonly<Record<string, string>> | null;
  /** Names of such settings that could not be passed on. */
  readonly childEnvMissing?: readonly string[];
  /** How the session writes dates and numbers and orders names (a BCP 47 tag). None: the default of this process. */
  readonly locale?: string;
}

export const validSessionCwd = (value: unknown): value is string =>
  typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') && Buffer.byteLength(value) <= 4096;

/** A locale this runtime has: for another one Intl would quietly use the default of the process. */
export function validSessionLocale(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  try {
    return Intl.DateTimeFormat.supportedLocalesOf(value).length === 1;
  } catch {
    return false;
  }
}

/** The settings the LLM child of this session's call gets (null: it inherits this process). Server code reads them only here. */
export function sessionLlmEnv(ctx: SessionContext): Readonly<Record<string, string>> | null {
  if (ctx.childEnvMissing?.length) {
    // With the rest of them the request would go somewhere the session did not choose.
    throw new Error(`this session's LLM settings could not be passed to the shared server (${ctx.childEnvMissing.join(', ')}: a relative path `
      + 'and no working directory), so no LLM call is made for it — make them absolute or unset them, '
      + 'or set MEMORY_BANK_SHARED_SERVER=0 to run a server per session');
  }
  return ctx.childEnv ?? null;
}

/**
 * The project a call is about: the one it names, else the session's working directory. Never an empty one, which
 * the scope filters would read as "every project".
 */
export function sessionProject(ctx: SessionContext, explicit: unknown, argument = 'project'): string {
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  if (ctx.cwd === null) {
    throw new Error(`this session's working directory could not be read, so there is no default project — pass \`${argument}\``);
  }
  return ctx.cwd;
}
