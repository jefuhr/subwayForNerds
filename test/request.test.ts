import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson } from '../src/request';

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

test('requests time out when the server never sends a response', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requestSignal: AbortSignal;
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => {
    requestSignal = options.signal!;
    return untilAborted(requestSignal);
  });
  const result = assert.rejects(requestJson('/board'), { name: 'TimeoutError' });
  t.mock.timers.tick(9999);
  assert.equal(requestSignal!.aborted, false);
  t.mock.timers.tick(1);
  await result;
  assert.equal(requestSignal!.aborted, true);
});

test('the deadline also covers a response body that never finishes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let readingBody = false;
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => ({
    ok: true,
    json() { readingBody = true; return untilAborted(options.signal!); },
  }));
  const result = assert.rejects(requestJson('/board'), { name: 'TimeoutError' });
  await Promise.resolve();
  assert.equal(readingBody, true);
  t.mock.timers.tick(10000);
  await result;
});

test('successful requests return JSON and release their timer and caller listener', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const caller = new AbortController();
  let requestSignal: AbortSignal;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/board');
    assert.equal(options.cache, 'no-cache');
    requestSignal = options.signal!;
    return new Response(JSON.stringify({ departures: [] }));
  });
  assert.deepEqual(await requestJson('/board', caller.signal), { departures: [] });
  t.mock.timers.tick(30000);
  caller.abort();
  assert.equal(requestSignal!.aborted, false);
});

test('HTTP errors keep their messages and release the request timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const [status, message] of [[404, 'No longer available in the current feed'], [503, 'Could not reach the train feed']] as const) {
    let requestSignal: AbortSignal;
    const mock = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      requestSignal = options.signal!;
      return new Response(null, { status });
    });
    await assert.rejects(requestJson('/board'), { message });
    t.mock.timers.tick(30000);
    assert.equal(requestSignal!.aborted, false);
    mock.mock.restore();
  }
});

test('caller cancellation still aborts an in-flight request with its original reason', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', (_url: string, options: RequestInit) => untilAborted(options.signal!));
  const caller = new AbortController(), reason = new Error('Panel closed');
  const result = assert.rejects(requestJson('/board', caller.signal), error => error === reason);
  caller.abort(reason);
  await result;
  await assert.rejects(requestJson('/board', caller.signal), error => error === reason);
});

test('network and JSON failures propagate and release the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const bodyFailure of [false, true]) {
    const error = new Error(bodyFailure ? 'Invalid JSON' : 'Network failed');
    let requestSignal: AbortSignal;
    const mock = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
      requestSignal = options.signal!;
      if (!bodyFailure) throw error;
      return { ok: true, json: async () => { throw error; } };
    });
    await assert.rejects(requestJson('/board'), received => received === error);
    t.mock.timers.tick(30000);
    assert.equal(requestSignal!.aborted, false);
    mock.mock.restore();
  }
});
