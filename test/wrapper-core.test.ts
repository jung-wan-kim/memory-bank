import { describe, it, expect } from 'vitest';
import {
  LineSplitter,
  SupervisorState,
  isInitializeResponse,
  decideSwap,
  abortedRequestError,
} from '../src/wrapper-core.js';

const INIT = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
const INITIALIZED = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
const INIT_RES = JSON.stringify({ jsonrpc: '2.0', id: 0, result: { ok: true } });

describe('LineSplitter', () => {
  it('does not interpret the tail of a discarded line as a new request', () => {
    const s = new LineSplitter();
    expect(s.push('x'.repeat(16 * 1024 * 1024 + 1))).toEqual([]);
    expect(s.push(INIT)).toEqual([]);
    expect(s.push('\n' + INITIALIZED + '\n')).toEqual([INITIALIZED]);
  });

  it('handles a fragmented large response and subsequent messages in the same chunk', () => {
    const s = new LineSplitter();
    const block = 'x'.repeat(8192);
    for (let i = 0; i < 512; i++) expect(s.push(block)).toEqual([]);
    expect(s.push('끝\n\n다음\nlast')).toEqual([block.repeat(512) + '끝', '', '다음']);
    expect(s.push(' line\n')).toEqual(['last line']);
  });

  it('reassembles lines across chunk boundaries', () => {
    const s = new LineSplitter();
    expect(s.push('{"a":')).toEqual([]);
    expect(s.push('1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(s.push(':3}\n')).toEqual(['{"c":3}']);
  });
});

describe('SupervisorState', () => {
  it('records the handshake and tracks outstanding requests', () => {
    const st = new SupervisorState();
    expect(st.canReplay()).toBe(false);
    st.onClientLine(INIT);
    st.onClientLine(INITIALIZED);
    expect(st.canReplay()).toBe(true);
    expect(st.initializeLine).toBe(INIT);
    expect(st.initializedLine).toBe(INITIALIZED);
    expect(st.idle()).toBe(false); // initialize itself outstanding
    st.onServerLine(INIT_RES);
    expect(st.idle()).toBe(true);
  });

  it('initializeAnswered distinguishes startup crash from mid-session crash', () => {
    const st = new SupervisorState();
    st.onClientLine(INIT);
    expect(st.initializeAnswered()).toBe(false); // client still waiting
    st.onServerLine(INIT_RES);
    expect(st.initializeAnswered()).toBe(true);
  });

  it('ignores server-initiated requests and client responses to them', () => {
    const st = new SupervisorState();
    st.onClientLine(INIT);
    st.onServerLine(INIT_RES);
    // server request (id + method) must not settle anything
    st.onServerLine(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'roots/list' }));
    expect(st.idle()).toBe(true);
    // client response to it (id, no method) must not be tracked as a request
    st.onClientLine(JSON.stringify({ jsonrpc: '2.0', id: 99, result: [] }));
    expect(st.idle()).toBe(true);
  });

  it('resetOutstanding clears in-flight after a crash respawn', () => {
    const st = new SupervisorState();
    st.onClientLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call' }));
    expect(st.idle()).toBe(false);
    st.resetOutstanding();
    expect(st.idle()).toBe(true);
  });

  it('outstandingRequestIds lists in-flight calls but excludes the initialize id (HIGH 4)', () => {
    const st = new SupervisorState();
    st.onClientLine(INIT); // id 0 = initialize
    st.onClientLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call' }));
    st.onClientLine(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'resources/read' }));
    expect(st.outstandingRequestIds().sort()).toEqual([7, 8]); // 0 (initialize) excluded
    st.onServerLine(JSON.stringify({ jsonrpc: '2.0', id: 7, result: {} }));
    expect(st.outstandingRequestIds()).toEqual([8]);
  });
});

describe('abortedRequestError', () => {
  it('is a valid JSON-RPC error bound to the aborted request id', () => {
    const m = JSON.parse(abortedRequestError(7));
    expect(m.id).toBe(7);
    expect(m.error.code).toBe(-32001);
    expect(typeof m.error.message).toBe('string');
    expect(m.result).toBeUndefined();
  });
});

describe('isInitializeResponse', () => {
  it('matches only the response with the initialize id', () => {
    expect(isInitializeResponse(INIT_RES, INIT)).toBe(true);
    expect(isInitializeResponse(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), INIT)).toBe(false);
    expect(isInitializeResponse(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'x' }), INIT)).toBe(false);
    expect(isInitializeResponse('garbage', INIT)).toBe(false);
  });
});

describe('decideSwap', () => {
  const ready = { idle: () => true, canReplay: () => true };
  it('swaps only on version change + handshake + idle', () => {
    expect(decideSwap('1.4.5', '1.4.6', ready)).toBe('swap');
    expect(decideSwap('1.4.5', '1.4.5', ready)).toBe('same-version');
    expect(decideSwap('1.4.5', null, ready)).toBe('same-version');
    expect(decideSwap('1.4.5', '1.4.6', { idle: () => false, canReplay: () => true })).toBe('wait-busy');
    expect(decideSwap('1.4.5', '1.4.6', { idle: () => true, canReplay: () => false })).toBe('no-handshake');
  });
});
