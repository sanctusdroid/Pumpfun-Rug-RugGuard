import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oldestFirst, successfulSignature } from '../src/solana-backfill.js';

test('backfill processes signature pages oldest to newest', () => {
  const page = [
    { signature: 'newest', slot: 30, err: null },
    { signature: 'middle', slot: 20, err: null },
    { signature: 'oldest', slot: 10, err: null }
  ];
  assert.deepEqual(oldestFirst(page).map((item) => item.signature), ['oldest', 'middle', 'newest']);
  assert.deepEqual(page.map((item) => item.signature), ['newest', 'middle', 'oldest']);
});

test('failed and malformed signatures are not dispatched', () => {
  assert.equal(successfulSignature({ signature: 'ok', slot: 1, err: null }), true);
  assert.equal(successfulSignature({ signature: 'failed', slot: 2, err: { InstructionError: [0, 'x'] } }), false);
  assert.equal(successfulSignature({ signature: '', slot: 2, err: null }), false);
  assert.equal(successfulSignature({ signature: 'bad-slot', slot: -1, err: null }), false);
});
