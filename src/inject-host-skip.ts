/**
 * Hosts the user switched injection off for: MEMORY_BANK_INJECT_HEADLESS=0 for `claude -p` and the Agent SDK,
 * MEMORY_BANK_INJECT_CODEX=0 for Codex (which does not say whether somebody sits at it, so all of it). Either of two
 * environments is enough: the hook's own, which may be set for one run only, and that of the process that computes.
 */
export function hostSkipReason(
  meta: { client?: string; entrypoint?: string },
  env: Record<string, string | undefined> = process.env,
): 'headless' | 'codex-off' | null {
  if (env.MEMORY_BANK_INJECT_HEADLESS === '0' && meta.entrypoint?.startsWith('sdk-')) return 'headless';
  if (env.MEMORY_BANK_INJECT_CODEX === '0' && meta.client === 'codex') return 'codex-off';
  return null;
}
