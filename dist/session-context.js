import path from 'node:path';
export const validSessionCwd = (value) => typeof value === 'string' && path.isAbsolute(value) && !value.includes('\0') && Buffer.byteLength(value) <= 4096;
/** A locale this runtime has: for another one Intl would quietly use the default of the process. */
export function validSessionLocale(value) {
    if (typeof value !== 'string' || value.length > 64)
        return false;
    try {
        return Intl.DateTimeFormat.supportedLocalesOf(value).length === 1;
    }
    catch {
        return false;
    }
}
/** The settings the LLM child of this session's call gets (null: it inherits this process). Server code reads them only here. */
export function sessionLlmEnv(ctx) {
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
export function sessionProject(ctx, explicit, argument = 'project') {
    if (typeof explicit === 'string' && explicit !== '')
        return explicit;
    if (ctx.cwd === null) {
        throw new Error(`this session's working directory could not be read, so there is no default project — pass \`${argument}\``);
    }
    return ctx.cwd;
}
