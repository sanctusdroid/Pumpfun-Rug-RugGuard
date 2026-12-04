import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SolanaEvidenceRpc } from '../src/solana-evidence.js';

test('retries a Solana HTTP 429 response using the bounded Retry-After delay', async () => {
  let calls = 0;
  const rpc = new SolanaEvidenceRpc('https://rpc-http-429.test', async () => {
    calls += 1;
    if (calls === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } });
    return new Response(JSON.stringify({ result: 1234 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  }, { minIntervalMs: 0, maxRetries: 1 });

  assert.equal(await rpc.call<number>('getSlot', []), 1234);
  assert.equal(calls, 2);
});

test('retries JSON-RPC rate-limit errors but does not retry ordinary RPC errors', async () => {
  let rateCalls = 0;
  const rateLimited = new SolanaEvidenceRpc('https://rpc-json-429.test', async () => {
    rateCalls += 1;
    return new Response(JSON.stringify(rateCalls === 1
      ? { error: { code: -32005, message: 'Too many requests' } }
      : { result: 99 }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, { minIntervalMs: 0, maxRetries: 1 });
  assert.equal(await rateLimited.call<number>('getSlot', []), 99);
  assert.equal(rateCalls, 2);

  let invalidCalls = 0;
  const invalid = new SolanaEvidenceRpc('https://rpc-invalid.test', async () => {
    invalidCalls += 1;
    return new Response(JSON.stringify({ error: { code: -32602, message: 'Invalid params' } }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  }, { minIntervalMs: 0, maxRetries: 3 });
  assert.equal(await invalid.call<number>('getSlot', []), null);
  assert.equal(invalidCalls, 1);
});

test('serializes requests across RPC clients sharing the same endpoint', async () => {
  let active = 0;
  let maxActive = 0;
  const fetcher: typeof fetch = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return new Response(JSON.stringify({ result: 1 }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  };
  const first = new SolanaEvidenceRpc('https://rpc-shared-queue.test', fetcher, {
    minIntervalMs: 0, maxRetries: 0
  });
  const second = new SolanaEvidenceRpc('https://rpc-shared-queue.test', fetcher, {
    minIntervalMs: 0, maxRetries: 0
  });

  const results = await Promise.all([
    first.call<number>('getSlot', []),
    second.call<number>('getSlot', [])
  ]);
  assert.deepEqual(results, [1, 1]);
  assert.equal(maxActive, 1);
});
