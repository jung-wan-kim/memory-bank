import { validSessionCwd, validSessionLocale } from './session-context.js';

/**
 * What only a session's own process can say: where it runs and how it writes dates. Code a shared server loads must
 * not ask, its process belongs to no session (test/source-rules.test.ts).
 */

/** The working directory of this process, or null when it cannot be read (it was removed). */
export function ownCwd(): string | null {
  try {
    const cwd = process.cwd();
    return validSessionCwd(cwd) ? cwd : null;
  } catch {
    return null;
  }
}

/** The locale Node made of LANG and LC_*, or null when it is none that can be passed on. */
export function ownLocale(): string | null {
  const { locale } = new Intl.DateTimeFormat().resolvedOptions();
  return validSessionLocale(locale) ? locale : null;
}
