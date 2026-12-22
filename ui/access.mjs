import crypto from 'node:crypto';

/**
 * Who gets an answer. The dashboard hands out whole conversations without a login, so it answers only what a browser on
 * this machine asked it directly: no other site, no other name for this address, nothing that came through a proxy.
 * More than that takes a token, and a tunnel has a port of its own, on which there is only the chat (README, "Web UI").
 */

/** An answer other than 200, with what goes out as JSON. */
export class HttpError extends Error {
  constructor(status, payload, headers = {}) {
    super(payload.message ?? payload.error);
    Object.assign(this, { status, payload, headers });
  }
}

const isLoopback = (host) => /^(localhost|::1|127(\.\d{1,3}){3})$/i.test(host.replace(/^\[|\]$/g, ''));

function portIn(env, name, fallback) {
  const port = env[name]?.trim();
  if (!port) return fallback;
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error(`${name}=${JSON.stringify(env[name])} is not a port (0-65535)`);
  return Number(port);
}

const MIN_TOKEN_LENGTH = 16;

/** Where to listen. Throws when the settings let in more people than they keep out. */
export function listenConfig(env) {
  const host = env.MEMORY_BANK_UI_HOST?.trim() || '127.0.0.1';
  const token = env.MEMORY_BANK_UI_TOKEN || null;
  const port = portIn(env, 'PORT', 3847);
  const publicPort = portIn(env, 'HUE_OS_PUBLIC_PORT', null);
  if (token && token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`MEMORY_BANK_UI_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters — use a long random value (e.g. \`openssl rand -hex 32\`)`);
  }
  if (!token && !isLoopback(host)) {
    throw new Error(`MEMORY_BANK_UI_HOST=${host} would show every conversation to the network with no login. Set MEMORY_BANK_UI_TOKEN `
      + `(${MIN_TOKEN_LENGTH}+ characters) to listen there, or unset MEMORY_BANK_UI_HOST to stay on 127.0.0.1.`);
  }
  if (publicPort !== null && !env.REPLACEMENT_OS_ACCESS_PASSWORD) {
    throw new Error('HUE_OS_PUBLIC_PORT is set but REPLACEMENT_OS_ACCESS_PASSWORD is not: the chat on the public port needs a password');
  }
  if (publicPort && publicPort === port) throw new Error('HUE_OS_PUBLIC_PORT must differ from PORT: the port of the dashboard is never the public one');
  return { host, port, token, publicPort, isLocal: isLoopback(host) };
}

/** Compares secrets in a time that does not tell how much of them is right. */
export function isSame(given, secret) {
  const [a, b] = [given, secret].map((text) => crypto.createHash('sha256').update(String(text)).digest());
  return typeof given === 'string' && crypto.timingSafeEqual(a, b);
}

export function cookieOf(headers, name) {
  return headers.cookie?.split(/;\s*/).find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** What the proxies and tunnels add. */
const PROXY_HEADERS = [
  'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'true-client-ip',
  'x-vercel-forwarded-for', 'x-hue-os-vercel-bridge', 'tailscale-funnel-request', 'ngrok-trace-id', 'via',
];

const partOf = (address, part) => { try { return new URL(address)[part]; } catch { return null; } };
export const isChat = (pathname) => ['/hue-os', '/replacement-os', '/os', '/replacement'].includes(pathname) || /^\/api\/(hue|replacement)-os\//.test(pathname);
export const TOKEN_COOKIE = 'memory_bank_ui_token';

/** Throws unless the dashboard may answer. True when the token came in the address, from where it goes into a cookie. */
export function admit({ method, headers, url }, token) {
  const isApi = url.pathname.startsWith('/api/');
  const isOtherSite = isApi && !['same-origin', 'none', undefined].includes(headers['sec-fetch-site']);
  if (isOtherSite || (headers.origin !== undefined && partOf(headers.origin, 'host') !== headers.host)) {
    throw new HttpError(403, { error: 'cross_origin', message: 'This server answers same-origin requests only.' });
  }
  if (!token) {
    const proxy = PROXY_HEADERS.find((name) => headers[name] !== undefined);
    if (!proxy && isLoopback(partOf(`http://${headers.host}`, 'hostname') ?? '')) return false;
    throw new HttpError(403, {
      error: 'local_only',
      message: `This port serves the dashboard to this machine only${proxy ? ` and does not answer proxied requests (${proxy})` : ': open it as http://localhost:<port>'}. A tunnel may point at HUE_OS_PUBLIC_PORT only.`,
    });
  }
  if (isChat(url.pathname)) return false; // it has a login of its own
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '')?.[1].trim();
  if (bearer ? isSame(bearer, token) : isSame(cookieOf(headers, TOKEN_COOKIE), encodeURIComponent(token))) return false;
  if (method === 'GET' && !isApi && isSame(url.searchParams.get('token'), token)) return true;
  throw new HttpError(401, {
    error: 'token_required', message: 'Send Authorization: Bearer <MEMORY_BANK_UI_TOKEN>, or open /?token=<MEMORY_BANK_UI_TOKEN> once in the browser.',
  });
}

/**
 * The address a limit is counted for. X-Forwarded-For is whatever the caller typed, unless a proxy of ours wrote it:
 * on the public port, and where MEMORY_BANK_UI_TRUST_PROXY=1 says so.
 */
export const addressOf = ({ headers, socket }, hasProxy) =>
  (hasProxy && headers['x-forwarded-for']?.split(',')[0].trim()) || socket.remoteAddress || 'unknown';

/** A whole number of the address. More than `max` counts as `max`; what is no number is refused, not taken for "all". */
function numberIn(params, name, fallback, min, max) {
  const text = params.get(name);
  if (!text) return fallback;
  if (!/^\d{1,9}$/.test(text) || Number(text) < min) throw new HttpError(400, { error: `invalid_${name}`, message: `${name} must be an integer ≥ ${min}` });
  return Math.min(Number(text), max);
}
export const pageOf = (params) => ({ limit: numberIn(params, 'limit', 50, 1, 200), offset: numberIn(params, 'offset', 0, 0, Infinity) });

const MAX_BODY_BYTES = 1024 * 1024;

/** The JSON a request brings. What is too long is read to its end, for the caller to get the answer, but not kept. */
export async function bodyOf(request) {
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > 32 * MAX_BODY_BYTES) break; // which ends the connection
    if (size <= MAX_BODY_BYTES) parts.push(part);
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, { error: 'body_too_large', message: `request body is larger than ${MAX_BODY_BYTES} bytes` });
  try { return size > 0 ? JSON.parse(Buffer.concat(parts).toString()) : {}; } catch {
    throw new HttpError(400, { error: 'invalid_json', message: 'request body is not JSON' });
  }
}

/** The texts of a request to translate: at most 50, of at most 2,000 characters each. */
export function textsOf(body) {
  const texts = body?.texts ?? [];
  const refuse = (error, message) => { throw new HttpError(400, { error, message }); };
  if (!Array.isArray(texts) || texts.some((text) => typeof text !== 'string')) refuse('invalid_texts', 'texts must be an array of strings');
  if (texts.length > 50) refuse('too_many_texts', 'at most 50 texts per request');
  if (texts.some((text) => text.length > 2000)) refuse('text_too_long', 'each text is at most 2000 characters');
  return texts;
}

/** JSON for a <script>: written so that nothing in it ends the element, and read back as the same value. */
const jsonForScript = (value) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => `\\u${character.charCodeAt().toString(16).padStart(4, '0')}`);

/** docs/graph-3d.html has a sample, to be looked at without a server: `numbers` take its place. */
export function withNumbers(page, numbers) {
  const [start, end] = ['var R=', 'var DOM='].map((mark) => page.indexOf(mark));
  if (start < 0 || end < start) throw new HttpError(500, { error: 'graph_template_mismatch', message: 'docs/graph-3d.html has no `var R={…}` block to fill with live data' });
  return `${page.slice(0, start)}var R=${jsonForScript(numbers)};\n${page.slice(end)}`;
}
