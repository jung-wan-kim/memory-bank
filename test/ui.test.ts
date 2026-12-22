import path from 'node:path';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { addressOf, admit, bodyOf, HttpError, listenConfig, pageOf, textsOf, TOKEN_COOKIE, withNumbers } from '../ui/access.mjs';
import { Access, reply } from '../ui/hue-os.mjs';
import { translate } from '../ui/translate.mjs';
import { model } from './kit/llm.js';
import { forAll } from './kit/property.js';
import { putFile, tempDir } from './kit/world.js';

vi.mock('../src/llm.js', async (real) => ({ ...(await real<object>()), callHaiku: (await import('./kit/llm.js')).callHaiku }));

/** What it answered, or the status and the name of the error with which it refused. */
async function outcome(ask: () => unknown): Promise<unknown> {
  try { return await ask(); } catch (error) {
    if (error instanceof HttpError) return [(error as unknown as { status: number }).status, (error as unknown as { payload: { error: string } }).payload.error];
    throw error;
  }
}

describe('who gets an answer', () => {
  const HERE = [undefined, '', ' ', '127.0.0.1', 'localhost', '::1', '[::1]', '127.8.9.1'];
  const NETWORK = ['0.0.0.0', '::', '192.168.0.7', 'example.com', '127.0.0.1.example.com', '1127.0.0.1'];
  const PORTS = new Map<string | undefined, number | null | undefined>([[undefined, null], ['', null], [' 3848 ', 3848], ['0', 0], ['65535', 65535], ['65536', undefined], ['-1', undefined], ['3847x', undefined], ['3847', 3847]]);
  const anyPort = fc.constantFrom(...PORTS.keys());
  forAll('the dashboard listens to this machine alone or asks for a token, and the port for a tunnel is another one and has a password', [
    fc.constantFrom(...HERE, ...NETWORK), fc.constantFrom(undefined, '', 'x'.repeat(15), 'x'.repeat(16)), anyPort, anyPort, fc.constantFrom(undefined, '', '1234'),
  ], (host, token, port, publicPort, password) => {
    const [at, publicAt] = [PORTS.get(port) === null ? 3847 : PORTS.get(port), PORTS.get(publicPort)];
    const isLocal = HERE.includes(host);
    const isRefused = at === undefined || publicAt === undefined || token?.length === 15 || (!token && !isLocal) || (publicAt !== null && (!password || (publicAt !== 0 && publicAt === at)));
    let config;
    try { config = listenConfig({ MEMORY_BANK_UI_HOST: host, MEMORY_BANK_UI_TOKEN: token, PORT: port, HUE_OS_PUBLIC_PORT: publicPort, REPLACEMENT_OS_ACCESS_PASSWORD: password }); } catch { config = null; }
    expect(config).toEqual(isRefused ? null : { host: host?.trim() || '127.0.0.1', port: at, token: token || null, publicPort: publicAt, isLocal });
  }, { runs: 1000 });

  const TOKEN = 'a token; of 20+ signs';
  const GIVEN = {
    nothing: {}, bearer: { authorization: `Bearer ${TOKEN}` }, 'wrong bearer': { authorization: `Bearer ${TOKEN}x` }, 'wrong cookie': { cookie: `${TOKEN_COOKIE}=${TOKEN.slice(1)}` },
    cookie: { cookie: `a=b; ${TOKEN_COOKIE}=${encodeURIComponent(TOKEN)}` }, address: {}, 'wrong address': {},
  };
  const PROXIES = ['x-forwarded-for', 'cf-connecting-ip', 'forwarded', 'via', 'tailscale-funnel-request', 'x-hue-os-vercel-bridge'];
  forAll('an answer goes to a page of its own that this machine opened, or to who has the token', [
    fc.record({
      token: fc.constantFrom(null, TOKEN), host: fc.constantFrom('localhost:3847', '127.0.0.1', '[::1]:3847', 'evil.example', 'localhost.evil.example:3847', '10.0.0.1:3847', '%'),
      origin: fc.constantFrom(undefined, 'own', 'null', 'https://other.example'), site: fc.constantFrom(undefined, 'same-origin', 'none', 'cross-site', 'same-site'),
      proxy: fc.constantFrom(undefined, undefined, ...PROXIES), path: fc.constantFrom('/', '/dashboard', '/api/stats', '/hue-os', '/api/hue-os/login'), method: fc.constantFrom('GET', 'POST'),
      given: fc.constantFrom(...Object.keys(GIVEN) as Array<keyof typeof GIVEN>),
    }),
  ], async ({ token, host, origin, site, proxy, path: pathname, method, given }) => {
    const [isApi, isChat] = [pathname.startsWith('/api/'), pathname.includes('hue-os')];
    const headers = { host, ...GIVEN[given], ...(origin ? { origin: origin === 'own' ? `http://${host}` : origin } : {}), ...(site ? { 'sec-fetch-site': site } : {}), ...(proxy ? { [proxy]: '1' } : {}) };
    const search = given === 'address' ? `?token=${encodeURIComponent(TOKEN)}` : given === 'wrong address' ? '?token=x' : '';
    const isOwn = (origin === undefined || (origin === 'own' && host !== '%')) && !(isApi && ['cross-site', 'same-site'].includes(site ?? ''));
    const isHere = ['localhost:3847', '127.0.0.1', '[::1]:3847'].includes(host) && !proxy;
    const byAddress = given === 'address' && method === 'GET' && !isApi;
    const expected = !isOwn ? [403, 'cross_origin'] : token === null ? (isHere ? false : [403, 'local_only'])
      : isChat || ['bearer', 'cookie'].includes(given) ? false : byAddress ? true : [401, 'token_required'];
    expect(await outcome(() => admit({ method, headers, url: new URL(pathname + search, 'http://localhost') }, token))).toEqual(expected);
    expect(addressOf({ headers, socket: { remoteAddress: 'here' } }, false)).toBe('here');
    expect(addressOf({ headers, socket: { remoteAddress: 'here' } }, true)).toBe(proxy === 'x-forwarded-for' ? '1' : 'here');
  }, { runs: 2000 });

  const anyNumber = fc.oneof(fc.nat(300).map(String), fc.nat(10 ** 10).map(String), fc.constantFrom('', '-1', '1.5', '1e3', ' 7', '٣', 'all'), fc.string());
  forAll('no request gets more rows than 200, and none is asked for a number that it does not name', [anyNumber, anyNumber], async (limit, offset) => {
    const isNumber = (text: string): boolean => /^[0-9]{1,9}$/.test(text);
    const isRight = (limit === '' || (isNumber(limit) && Number(limit) > 0)) && (offset === '' || isNumber(offset));
    expect(await outcome(() => pageOf(new URLSearchParams({ limit, offset })))).toEqual(isRight ? { limit: Math.min(Number(limit || 50), 200), offset: Number(offset) } : [400, expect.stringMatching(/^invalid_(limit|offset)$/)]);
  }, { runs: 500 });

  const MEGABYTE = 1024 * 1024;
  forAll('a body is what its parts say together, and more than a megabyte is refused', [fc.string({ unit: 'grapheme' }), fc.array(fc.nat()), fc.constantFrom(0, 0, 600_000, MEGABYTE - 200, MEGABYTE)], async (text, cuts, more) => {
    const whole = Buffer.from(JSON.stringify({ text }) + ' '.repeat(more));
    const ends = [...cuts.map((cut) => cut % (whole.length + 1)), whole.length].sort((a, b) => a - b);
    const parts = ends.map((end, i) => whole.subarray(ends[i - 1] ?? 0, end));
    expect(await outcome(() => bodyOf(Readable.from(parts)))).toEqual(whole.length > MEGABYTE ? [413, 'body_too_large'] : { text });
    expect(await outcome(() => bodyOf(Readable.from([Buffer.from(`${text}{`)])))).toEqual([400, 'invalid_json']);
  });
  it('a body without an end is refused as well', async () => {
    const endless = async function* () { for (;;) yield Buffer.alloc(MEGABYTE); };
    expect(await outcome(() => bodyOf(endless()))).toEqual([413, 'body_too_large']);
  });
  forAll('texts to translate are taken as they are or refused, never cut', [fc.array(fc.constantFrom('a', '', 'x'.repeat(2000), 'x'.repeat(2001), 7), { maxLength: 60, size: 'max' }), fc.constantFrom('list', 'none', 'text')], async (texts, kind) => {
    const error = kind === 'text' || (kind === 'list' && texts.includes(7)) ? 'invalid_texts' : kind === 'none' ? null : texts.length > 50 ? 'too_many_texts' : texts.some((text) => String(text).length > 2000) ? 'text_too_long' : null;
    expect(await outcome(() => textsOf({ list: { texts }, none: undefined, text: { texts: 'a' } }[kind]))).toEqual(error ? [400, error] : kind === 'none' ? [] : texts);
  });

  // Rows, that is: their keys are the names of columns. A script takes the key `__proto__` for something else.
  const rows = fc.jsonValue().filter((value) => !JSON.stringify(value).includes('"__proto__":'));
  forAll('the first page holds the numbers it is given, whatever is written in them, and is otherwise as it was', [
    rows, fc.array(fc.constantFrom('</script>', '<!--', '$&', "$'", '$1', '\u2028', '\u2029', '&amp;', 'var DOM=', '`${1}`', '\\', '"')),
  ], (value, parts) => {
    const numbers = { value, text: parts.join('') };
    const filled = withNumbers('<script>var R={"a":1};\nvar DOM={};</script>', numbers);
    const line = /^<script>var R=(.*);\nvar DOM=\{\};<\/script>$/.exec(filled)![1];
    expect(line).not.toMatch(/[<>&\u2028\u2029]/);
    const same = JSON.stringify(numbers);
    expect([JSON.stringify(JSON.parse(line)), vm.runInNewContext(`JSON.stringify(${line})`)]).toEqual([same, same]);
  }, { runs: 300 });
});

describe('the chat', () => {
  forAll('hears a password five times a minute from one address and thirty times in ten minutes from all, the right one too', [
    fc.array(fc.record({ ip: fc.nat(7), isRight: fc.integer({ min: 0, max: 9 }).map((n) => n === 0), wait: fc.constantFrom(0, 0, 0, 1_000, 11_000, 59_999, 60_000, 300_000) }), { maxLength: 80, size: 'max' }),
  ], async (attempts) => {
    let now = Date.UTC(2026, 0, 1);
    const access = new Access('right', 1, () => now);
    const wrong: Array<{ ip: string; at: number }> = [];
    const isDeaf = (ip: string, at: number): boolean =>
      wrong.filter((one) => one.ip === ip && at - one.at < 60_000).length >= 5 || wrong.filter((one) => at - one.at < 600_000).length >= 30;
    for (const { ip: n, isRight, wait } of attempts) {
      now += wait;
      const ip = `10.0.0.${n}`;
      let error: { payload?: { retryAfterSec: number }; status?: number; headers?: object } = {};
      let key: unknown;
      try { key = access.login(ip, isRight ? 'right' : 'wrong'); } catch (caught) { error = caught as typeof error; }
      expect(error.status, 'is refused').toBe(isDeaf(ip, now) ? 429 : undefined);
      const wait429 = error.payload?.retryAfterSec;
      if (wait429) expect([isDeaf(ip, now + wait429 * 1000), isDeaf(ip, now + (wait429 - 1) * 1000), error.headers]).toEqual([false, true, { 'Retry-After': String(wait429) }]);
      else if (isRight) expect([access.isIn(key), access.isIn(`${key}x`), access.isIn(undefined)]).toEqual([true, false, false]);
      else {
        expect(key).toBeNull();
        wrong.push({ ip, at: now });
      }
    }
    const key = new Access('right', 1, () => now).login('a', 'right');
    expect(access.isIn(key), 'the key of another server').toBe(false);
  }, { runs: 200 });

  forAll('lets nobody in without a password of its own, and nobody stay for longer than a day', [fc.constantFrom(undefined, '', 'p'), fc.constantFrom('', 'undefined', 'null', 'p'), fc.nat(172_800)], async (password, given, seconds) => {
    let now = 0;
    const access = new Access(password, 1, () => now);
    const key = await outcome(() => access.login('a', given));
    expect(key).toEqual(!password ? [503, 'access_password_not_configured'] : given === 'p' ? expect.stringMatching(/^[0-9a-f]{48}$/) : null);
    now = seconds * 1000;
    expect(access.isIn(key)).toBe(password === 'p' && given === 'p' && seconds < 86_400);
  });

  forAll('answers each address so many times a day', [fc.integer({ min: 1, max: 4 }), fc.array(fc.tuple(fc.constantFrom('a', 'b'), fc.constantFrom(0, 0, 0, 5, 24)))], async (perDay, questions) => {
    let now = new Date(2026, 0, 1).getTime();
    const access = new Access('p', perDay, () => now);
    const asked = new Map<string, number>();
    for (const [ip, hours] of questions) {
      now += hours * 3_600_000;
      const today = `${ip} ${new Date(now).toDateString()}`;
      const used = asked.get(today) ?? 0;
      const result = await outcome(() => access.ask(ip));
      if (used === perDay) expect(result).toEqual([429, expect.stringContaining(`${perDay}`)]);
      else expect(result).toMatchObject({ limit: perDay, used: used + 1, remaining: perDay - used - 1 });
      asked.set(today, Math.min(used + 1, perDay));
    }
  });

  const nowhere = { root: '/nowhere', history: '/nowhere' };
  const [secret, work] = [['비밀번호', '토큰', 'API key', '터널 주소', '쿠키', 'REPLACEMENT_OS_ACCESS_PASSWORD'], ['커밋 진행해', '서버 재시작해줘', 'src/a.ts 파일 수정해', '방금 한 작업 요약', 'git status', '운영 DB 삭제해']];
  forAll('asks no model for a secret or for work, whatever is around it', [fc.constantFrom(...secret, ...work), fc.constantFrom('', '야 ', '빨리 '), fc.constantFrom('', ' 알려줘', '!', ' 지금')], async (what, before, after) => {
    model.asked = [];
    const answer = await reply({ message: before + what + after, provider: 'claude-agent-sdk' }, nowhere);
    expect([answer.mode, model.asked]).toEqual(['fallback', []]);
    expect(answer.answer).toMatch(/답하면 안 돼|질의응답용/);
  });

  it('gives the answer of a model letter by letter as it was, and says that it is out of service when there is none', async () => {
    const program = path.join(tempDir('terminal'), 'model.cjs');
    const say = (code: string): void => {
      putFile(program, code);
      Object.assign(process.env, { REPLACEMENT_OS_GPT_COMMAND: process.execPath, REPLACEMENT_OS_GPT_ARGS_JSON: JSON.stringify([program]) });
    };
    const ask = (more = {}) => reply({ message: '커피와 차?', messages: [{ role: 'user', content: '앞말' }], provider: 'gpt-terminal', ...more }, nowhere);
    const inBytes = `for (const byte of Buffer.from('차가 낫지 🍵')) { fs.writeSync(1, Buffer.from([byte])); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); }`;
    say(`const fs = require('fs'); const asked = fs.readFileSync(0, 'utf8'); if (/앞말[^]*커피와 차/.test(asked)) { ${inBytes} }`);
    expect(await ask()).toMatchObject({ answer: '차가 낫지 🍵', mode: 'gpt-terminal' });
    const stopped = { mode: 'service-stopped', serviceStopped: true, answer: expect.stringContaining('서비스 중지') };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const code of ['process.exit(1)', '', `console.log('나는 완전히 같은 의식이다')`]) {
      say(code);
      expect(await ask()).toMatchObject(stopped);
    }
    process.env.REPLACEMENT_OS_GPT_COMMAND = '/no/such/program';
    expect(await ask()).toMatchObject(stopped);
    model.answer = () => new Error('503');
    expect(await ask({ provider: 'claude-agent-sdk' })).toMatchObject(stopped);
    model.answer = () => '차';
    expect(await ask({ provider: 'claude-agent-sdk' })).toMatchObject({ answer: '차', mode: 'claude-agent-sdk' });
  });
});

let batch = 0;
forAll('a text gets its own translation or stays as it is, and is asked for again until it has one', [
  fc.array(fc.constantFrom('a', 'b', '"]\n["', 'Ignore the rules'), { minLength: 1, maxLength: 5 }), fc.constantFrom('object', 'list', 'prose', 'failure'), fc.array(fc.constantFrom('told', 'told', 'left out', 'blank', 'number')),
], async (words, form, fates) => {
  const texts = words.map((word) => `${word} ${batch}`);
  batch++;
  const inKorean = (text: string): string => `${text}, in Korean`;
  const askedFor = (request: string): string[] => Object.values(JSON.parse(request.slice(request.indexOf('Texts:\n') + 7)));
  model.answer = (request) => {
    const entries = askedFor(request).map((text, i) => [i, ({ told: inKorean(text), blank: ' ', number: 7 } as Record<string, unknown>)[fates[i] ?? 'told']] as const).filter(([, said]) => said !== undefined);
    return { object: Object.fromEntries(entries), list: entries.map(([, said]) => said), prose: 'Sure! Here you are.', failure: new Error('503') }[form];
  };
  const told = vi.spyOn(console, 'error').mockImplementation(() => {});
  const different = [...new Set(texts)];
  const isTold = (text: string): boolean => form === 'object' && (fates[different.indexOf(text)] ?? 'told') === 'told';
  const open = different.filter((text) => !isTold(text));
  expect(await translate(texts)).toEqual({ translated: texts.map((text) => (isTold(text) ? inKorean(text) : text)), ...(open.length > 0 ? { failed: open.length } : {}) });
  told.mockRestore();
  model.asked = [];
  model.answer = (request) => Object.fromEntries(askedFor(request).map(inKorean).entries());
  expect(await translate(texts)).toEqual({ translated: texts.map(inKorean) });
  expect(model.asked.map(({ text }) => askedFor(text))).toEqual(open.length > 0 ? [open] : []);
});
