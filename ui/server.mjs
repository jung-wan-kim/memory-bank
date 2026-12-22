import fs from 'node:fs';
import http from 'node:http';
import { openReadOnlyDatabase } from '../dist/db.js';
import { ensureNativeAbi } from '../dist/node-abi.js';
import { getDbPath } from '../dist/paths.js';
import { addressOf, admit, bodyOf, cookieOf, HttpError, isChat, listenConfig, textsOf, TOKEN_COOKIE, withNumbers } from './access.mjs';
import { Access, chatsPerDay, COOKIE, cookieFor, pageFor, publication, reply } from './hue-os.mjs';
import * as queries from './queries.mjs';
import { translate } from './translate.mjs';

/** The dashboard, a server for the browser of this machine: `node ui/server.cjs` (README, "Web UI"). */

ensureNativeAbi('Memory Bank UI');
const refuse = (what) => (error) => {
  console.error(`${what} not started: ${error.message}`);
  process.exit(1);
};
let config;
try { config = listenConfig(process.env); } catch (error) { refuse('Memory Bank UI')(error); }
const access = new Access(process.env.REPLACEMENT_OS_ACCESS_PASSWORD, chatsPerDay());

let opened;
/** The index as it is now: when another file has taken its place, as after a restored backup, that one is opened. */
function index() {
  const stat = fs.statSync(getDbPath(), { throwIfNoEntry: false });
  const file = stat && `${stat.dev}:${stat.ino}`;
  if (opened?.file !== file) {
    opened?.db.close();
    opened = file && { file, db: openReadOnlyDatabase() };
  }
  if (!opened) throw new HttpError(503, { error: 'no_index', message: 'There is no index yet: run `memory-bank sync` first.' });
  return opened.db;
}

const fileOf = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const graphPage = () => withNumbers(fileOf('../docs/graph-3d.html'), queries.graph(index()));
const PAGES = { '/': graphPage, '/graph': graphPage, '/dashboard': () => fileOf('dashboard.html') };
const API = {
  stats: () => queries.stats(index()),
  projects: () => queries.projects(index()),
  search: ({ params }) => queries.search(index(), params),
  exchange: ({ params }) => queries.exchange(index(), params),
  'user-prompts': ({ params }) => queries.prompts(index(), params),
  'project-detail': ({ params }) => queries.project(index(), params),
  'graph-data': () => queries.graph(index()),
  translate: async ({ request }) => translate(textsOf(await bodyOf(request))),
};
const CHAT_API = {
  profile: ({ ip }) => ({ ...publication(), quota: access.quota(ip) }),
  chat: async ({ request, ip, signal }) => {
    const body = await bodyOf(request);
    const quota = access.ask(ip);
    return { ...(await reply(body, { signal })), quota };
  },
};
const found = (table, name) => (Object.hasOwn(table, name) ? table[name] : () => { throw new HttpError(404, { error: 'not_found' }); });

/** The answer of the chat: a page, or the JSON of /api/hue-os/<name>, which but for the login is for who is in. */
async function answerOfChat(pathname, asked) {
  const key = cookieOf(asked.request.headers, COOKIE);
  if (!pathname.startsWith('/api/')) return { html: pageFor(access, key) };
  const name = pathname.split('/').at(-1);
  if (name === 'login') {
    const given = access.login(asked.ip, String((await bodyOf(asked.request))?.password ?? ''));
    return given ? { json: { ok: true }, headers: { 'Set-Cookie': cookieFor(given) } } : { json: { ok: false, error: 'invalid_password' } };
  }
  if (!access.isIn(key)) throw new HttpError(401, { error: 'authentication_required' });
  return { json: await found(CHAT_API, name)(asked) };
}

/** The public port, at which a tunnel points, has the chat and nothing else, whatever a request says of itself. */
async function answer(request, isPublic, signal) {
  if (!URL.canParse(request.url, 'http://localhost')) throw new HttpError(400, { error: 'bad_request' });
  const url = new URL(request.url, 'http://localhost');
  const { pathname, searchParams: params } = url;
  if (isPublic && !isChat(pathname)) throw new HttpError(404, { error: 'not_found' });
  if (!isPublic && admit({ method: request.method, headers: request.headers, url }, config.token)) {
    params.delete('token');
    const cookie = `${TOKEN_COOKIE}=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/`;
    return { status: 302, html: '', headers: { Location: pathname + url.search, 'Set-Cookie': cookie } };
  }
  const asked = { request, signal, params, ip: addressOf(request, isPublic || process.env.MEMORY_BANK_UI_TRUST_PROXY === '1') };
  if (isChat(pathname)) return answerOfChat(pathname, asked);
  if (pathname.startsWith('/api/')) return { json: await found(API, pathname.slice(5))(asked) };
  return { html: found(PAGES, pathname)() };
}

const listener = (isPublic) => async (request, response) => {
  const gone = new AbortController();
  response.on('close', () => gone.abort());
  const { status = 200, html, json, headers } = await answer(request, isPublic, gone.signal).catch((error) => {
    if (!(error instanceof HttpError)) console.error(`${request.method} ${request.url.split('?')[0]}: ${error.message}`);
    return { status: error.status ?? 500, json: error.payload ?? { error: error.message }, headers: error.headers };
  });
  response.writeHead(status, {
    'Content-Type': `${html === undefined ? 'application/json' : 'text/html'}; charset=utf-8`,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...headers,
  });
  response.end(html ?? JSON.stringify(json));
};

const placeOf = (server) => { const { address, port } = server.address(); return { at: `${address.includes(':') ? `[${address}]` : address}:${port}`, port }; };
const server = http.createServer(listener(false)).on('error', refuse('Memory Bank UI'));
server.listen(config.port, config.host, () => {
  const { at, port } = placeOf(server);
  const shown = `http://${config.isLocal ? `localhost:${port}` : at}`;
  console.log(`Listening on ${at} (${config.isLocal ? 'this machine only' : 'token required'})`);
  console.log(`Memory Bank UI: ${shown}${config.token ? '  — open /?token=<MEMORY_BANK_UI_TOKEN> once to sign this browser in' : ''}`);
  console.log(`Hue OS: ${shown}/hue-os`);
});
if (config.publicPort !== null) {
  const open = http.createServer(listener(true)).on('error', refuse('Hue OS public listener'));
  open.listen(config.publicPort, '127.0.0.1', () => {
    console.log(`Hue OS public listener on ${placeOf(open).at} (chat routes only — point the tunnel here, never at the dashboard port)`);
  });
}
