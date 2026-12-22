#!/usr/bin/env node
/**
 * UserPromptSubmit hook: what past sessions decided about the prompt, for its context.
 *
 * Passes what the hook got on to the inject daemon and prints the block that comes back (dist/inject-protocol.js);
 * when no daemon answers, dist/inject-fallback.js computes it here. The native client (native/inject-client) does the
 * same as this one and hands over to it when no daemon answered: it has asked already, and why it got no answer comes in
 * MEMORY_BANK_INJECT_DAEMON_FAILED. MEMORY_BANK_INJECT_FALLBACK_REASON says the same to a run of this script under
 * another node.
 *
 * What is imported here is paid for on every prompt: Node's own modules and small ones of this package.
 */
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readHookInput } from '../dist/hook-stdin.js';
import { ANSWER_WAIT_MS, HOOK_BUDGET_MS, millisecondsOf, patienceMs, REQUEST_ENV, STDIN_WAIT_MS, WARMING_WAIT_MS } from '../dist/inject-protocol.js';
import { ownCwd } from '../dist/own-cwd.js';
import { indexDirOf } from '../dist/paths.js';
import { ownVersion } from '../dist/proc.js';
import { injectSocketPathIn } from '../dist/version-guard.js';

const { env } = process;
const patience = patienceMs(millisecondsOf(env.MEMORY_BANK_INJECT_HOOK_BUDGET_MS, HOOK_BUDGET_MS));
/** Not longer than the hook may wait in all. */
const atMost = (ms) => Math.max(0, Math.min(ms, patience - process.uptime() * 1000));

/** Resolves to the block and `close`, which tells the daemon a last word, or to { failed: why }. */
function askDaemon(request) {
  return new Promise((resolve) => {
    const socket = injectSocketPathIn(indexDirOf(env), ownVersion());
    if (socket === null) return resolve({ failed: 'socket-path-too-long' });
    let heard = Buffer.alloc(0);
    let isConnected = false;
    let isWarming = false;
    let timer;
    // The daemon ends its side with the answer, and it still wants to hear that the block is out.
    const conn = net.connect({ path: socket, allowHalfOpen: true });
    const end = (answer) => {
      clearTimeout(timer);
      if (answer.failed) conn.destroy();
      resolve(answer);
    };
    const waitFor = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(end, atMost(ms), { failed: 'daemon-timeout' });
    };
    const read = (chunk) => {
      heard = Buffer.concat([heard, chunk]);
      const at = heard.indexOf('\n');
      if (at < 0) return;
      const [word, bytes] = heard.toString('utf8', 0, at).split(' ');
      const rest = heard.subarray(at + 1);
      if (word === 'warming') {
        if (!isWarming) waitFor(WARMING_WAIT_MS); // once: a daemon that never gets ready must not hold the prompt
        isWarming = true;
        heard = Buffer.alloc(0);
        read(rest);
      } else if (word !== 'ok' || !/^\d+$/.test(bytes)) {
        end({ failed: 'daemon-error' });
      } else if (rest.length >= Number(bytes)) {
        end({ block: rest.toString('utf8', 0, Number(bytes)), close: (word) => conn.end(word) });
      }
    };
    waitFor(ANSWER_WAIT_MS);
    conn.on('connect', () => {
      isConnected = true;
      conn.write(`${JSON.stringify(request)}\n`);
    });
    conn.on('data', read);
    conn.on('end', () => end({ failed: 'daemon-closed' }));
    conn.on('error', () => end({ failed: isConnected ? 'daemon-closed' : 'no-daemon' }));
  });
}

/** Resolves to whether the host took the block. */
const print = (block) => new Promise((resolve) => {
  process.stdout.on('error', () => { /* the host is gone: `write` says so */ });
  process.stdout.write(`${block}\n`, (error) => resolve(!error));
});

const checked = (value, shape) => (shape.test(value ?? '') ? value : null);
const handedOver = checked(env.MEMORY_BANK_INJECT_DAEMON_FAILED, /^[a-z-]{1,40}$/);
const request = {
  stdin: await readHookInput(process.stdin, atMost(STDIN_WAIT_MS)),
  env: Object.fromEntries(REQUEST_ENV.map((name) => [name, env[name]])),
  cwd: ownCwd() ?? '',
  req_id: checked(env.MEMORY_BANK_INJECT_REQ_ID, /^[A-Za-z0-9-]{1,40}$/) ?? randomUUID(),
  client_impl: handedOver ? 'native' : 'node',
};
const failed = checked(env.MEMORY_BANK_INJECT_FALLBACK_REASON, /^[a-z-]{1,40}$/) ?? handedOver;
const answer = failed ? { failed } : await askDaemon(request);
if (answer.failed) {
  const { computeHere } = await import('../dist/inject-fallback.js');
  await computeHere(request, answer.failed, fileURLToPath(import.meta.url), print);
} else {
  answer.close(answer.block && await print(answer.block) ? 'delivered\n' : '');
}
