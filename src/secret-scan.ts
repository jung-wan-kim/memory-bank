/**
 * Whether a text carries something shaped like a credential. A stored fact is shown again in prompts, search results
 * and the files that go to other devices, so one with a secret in it is refused where facts enter the store and where
 * they leave it. Refused, not rewritten: without its value such a fact says nothing.
 * A provider's prefix or a fixed layout decides most rules, and the value has to look generated, so that a placeholder
 * ("sk_live_xxxxxxxx", "Bearer <token>") passes. Behind a keyword alone ("the token is …") it also has to be long and
 * random-looking, so that names of variables, hyphenated words and commit hashes pass.
 * Not caught: a short or purely alphabetic password, a value with other punctuation than "_-+=", and a token of a
 * provider without a prefix that no keyword announces.
 */

const VALUE = 'A-Za-z0-9_\\-+=';
const KEYWORD = '(?<![A-Za-z])(?:api[ _-]?key|api\\s?키|secret(?:[ _-]?key)?|access[ _-]?key|private[ _-]?key|token'
  + '|password|passwd|비밀번호|시크릿|토큰)';

/** A stretch between '-' and '_' that mixes letters and digits: random values have one, wording does not. */
const hasRandomRun = (value: string, length: number): boolean =>
  value.split(/[-_]/).some((run) => run.length >= length && /[0-9]/.test(run) && /[A-Za-z]/.test(run));

/** Letters and digits together or both cases, and enough different ones: not "xxxxxxxx", "YOUR_TOKEN_HERE" or "0000…". */
function looksGenerated(value: string): boolean {
  const different = new Set(value).size;
  if (/[0-9]/.test(value) && /[A-Za-z]/.test(value)) return different >= 6;
  return /[a-z]/.test(value) && /[A-Z]/.test(value) && different >= 10;
}

/** Keys that are public by design. Behind "secret key=" the value begins with "key=". */
const PUBLIC_VALUE = /(?:^|=)(?:sb_publishable_|pk_(?:live|test)_)/;
const isAnnouncedSecret = (value: string): boolean => !PUBLIC_VALUE.test(value) && hasRandomRun(value, 12);
/** What git and checksum tools print. Right behind a keyword ("the pagination token <uuid>") it is what the keyword names, not its value. */
const UUID_OR_DIGEST = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** As whole words of an upper-case name: neither MONKEY_PATCH nor TOKENIZER_ID has one. */
const NAMES_A_SECRET = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD)(?:_|$)/;

/** The kind of credential, where to look, and which matches count (default: every one). */
type Rule = [reason: string, pattern: RegExp, counts?: (groups: string[]) => boolean];
const generated = ([value]: string[]): boolean => looksGenerated(value);

const RULES: Rule[] = [
  // Only a digit may not come before it: in an API address it follows "bot", in Korean text a particle.
  ['secret-telegram-bot-token', /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
  ['secret-api-key', /(?<![A-Za-z0-9])sk-([A-Za-z0-9_-]{20,})/g, ([value]) => hasRandomRun(value, 16)],
  ['secret-github-token', /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['secret-slack-token', /(?<![A-Za-z0-9])xox[a-z]-[A-Za-z0-9-]{20,}/g],
  // Whoever has the address of a webhook can post with it.
  ['secret-slack-webhook-url', /hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/([A-Za-z0-9]{16,})/g, generated],
  ['secret-discord-webhook-url', /discord(?:app)?\.com\/api\/webhooks\/\d{15,}\/([A-Za-z0-9_-]{30,})/g, generated],
  ['secret-aws-access-key-id', /(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g],
  ['secret-jwt', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['secret-private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ['secret-supabase-key', /(?<![A-Za-z0-9])(?:sb_secret_[A-Za-z0-9_-]{20,}|sbp_[0-9a-f]{40})/g],
  ['secret-google-api-key', /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ['secret-npm-token', /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/g],
  ['secret-stripe-key', /(?<![A-Za-z0-9])(?:sk|rk)_(?:live|test)_([A-Za-z0-9]{16,})/g, generated],
  ['secret-stripe-webhook-secret', /(?<![A-Za-z0-9])whsec_([A-Za-z0-9]{24,})/g, generated],
  ['secret-paddle-api-key', /(?<![A-Za-z0-9])pdl_(?:live|sdbx)_apikey_([A-Za-z0-9_]{20,})/g, generated],
  ['secret-gitlab-token', /(?<![A-Za-z0-9])glpat-([A-Za-z0-9_-]{20,})/g, generated],
  ['secret-huggingface-token', /(?<![A-Za-z0-9])hf_([A-Za-z0-9]{30,})/g, generated],
  ['secret-google-oauth-client-secret', /(?<![A-Za-z0-9])GOCSPX-([A-Za-z0-9_-]{20,})/g, generated],
  ['secret-vercel-token', /(?<![A-Za-z0-9])vc[a-z]_([A-Za-z0-9]{40,})/g, generated],
  ['secret-pypi-token', /(?<![A-Za-z0-9])pypi-(AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,})/g, generated],
  // Groq, Replicate, Notion, Linear, xAI, Perplexity; Figma; DigitalOcean; SendGrid; Mapbox
  ['secret-provider-token', /(?<![A-Za-z0-9])(?:gsk_|r8_|ntn_|lin_api_|xai-|pplx-)([A-Za-z0-9]{30,})/g, generated],
  ['secret-provider-token', /(?<![A-Za-z0-9])figd_([A-Za-z0-9_-]{40,})/g, generated],
  ['secret-provider-token', /(?<![A-Za-z0-9])do[opr]_v1_([0-9a-f]{64})/g, generated],
  ['secret-provider-token', /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.([A-Za-z0-9_-]{30,})/g, generated],
  ['secret-provider-token', /(?<![A-Za-z0-9])sk\.eyJ[A-Za-z0-9_-]{20,}\.([A-Za-z0-9_-]{16,})/g, generated],
  ['secret-authorization-header', /\bBearer\s{1,4}([A-Za-z0-9._~+/=-]{20,})/gi, ([value]) => hasRandomRun(value.replace(/[^A-Za-z0-9]/g, '-'), 16)],
  ['secret-authorization-header', /\bAuthorization["'`]?\s{0,4}[:=]\s{0,4}["'`]?Basic\s{1,4}([A-Za-z0-9+/=]{16,})/gi, generated],
  // scheme://user:password@host, but not "${DB_PASSWORD}", "[YOUR-PASSWORD]" or "****"
  ['secret-url-credentials', /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]{0,64}:([^\s/@]{8,128})@/gi,
    ([value]) => !/[<>[\]{}$*]/.test(value) && looksGenerated(value)],
  // "<keyword> = <value>"
  ['secret-credential-assignment', new RegExp(`${KEYWORD}["'\`]?\\s*[:=]\\s*["'\`]?([${VALUE}]{16,})`, 'gi'), ([value]) => isAnnouncedSecret(value)],
  // "<ENV_NAME> = <value>". The value is looked at but not consumed, for the next name may be in it, and only its beginning:
  // a line of "A=A=A=…" would be read to its end from every '='.
  ['secret-credential-assignment', new RegExp(`(?<![A-Za-z0-9_])([A-Z][A-Z0-9_]{2,63})["'\`]?\\s{0,4}[:=]\\s{0,4}["'\`]?(?=([${VALUE}]{16,200}))`, 'g'),
    ([name, value]) => NAMES_A_SECRET.test(name) && isAnnouncedSecret(value)],
  // "<keyword> is <value>", "<keyword><Korean particle> <value>", "<keyword> <value>"
  ['secret-credential-in-prose', new RegExp(`${KEYWORD}([가-힣]{0,4})(?:\\s{1,8}(is|was|are|값|값은|값이))?\\s{1,8}["'\`(]?([${VALUE}]{16,})`, 'gi'),
    ([particle, link, value]) => isAnnouncedSecret(value) && (particle !== '' || link !== undefined || !UUID_OR_DIGEST.test(value))],
];

/** Every rule needs a word this long, or the head of a key block. */
const WORTH_A_LOOK = /\S{15}|-----BEGIN /;

/** Why this text must not be stored: the kind of credential in it, never the credential. Null when there is none. */
export function secretRejectReason(text: unknown): string | null {
  if (typeof text !== 'string' || !WORTH_A_LOOK.test(text)) return null;
  for (const [reason, pattern, counts] of RULES) {
    for (const match of text.matchAll(pattern)) if (!counts || counts(match.slice(1))) return reason;
  }
  return null;
}
