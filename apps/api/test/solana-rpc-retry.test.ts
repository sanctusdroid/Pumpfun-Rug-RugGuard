import assert from 'node:assert/strict';
import test from 'node:test';
import { retryRpcResult } from '../src/solana-rpc-retry.js';

test('retries a transient RPC null and returns the later result', async () => {
  let attempts = 0;
  const delays: number[] = [];
  const result = await retryRpcResult(async () => {
    attempts += 1;
    return attempts === 3 ? { slot: 123 } : null;
  }, {
    attempts: 5,
    initialDelayMs: 100,
    maxDelayMs: 400,
    sleep: async (milliseconds) => { delays.push(milliseconds); }
  });

  assert.deepEqual(result, { slot: 123 });
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [100, 200]);
});

test('returns null after all RPC retries are exhausted', async () => {
  let attempts = 0;
  const result = await retryRpcResult(async () => {
    attempts += 1;
    return null;
  }, {
    attempts: 4,
    initialDelayMs: 50,
    maxDelayMs: 100,
    sleep: async () => undefined
  });

  assert.equal(result, null);
  assert.equal(attempts, 4);
});
