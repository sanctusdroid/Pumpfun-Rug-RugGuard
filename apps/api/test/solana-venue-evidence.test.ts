import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { decodeLaunchLabPool, decodeRaydiumCpmmPool } from '../src/solana-venue-evidence.js';

const launchLab = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const cpmm = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const mint = 'So11111111111111111111111111111111111111112';
const quote = '11111111111111111111111111111111';

function encodeBase58(value: string): Buffer {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const char of value) n = n * 58n + BigInt(alphabet.indexOf(char));
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  let zeros = 0;
  while (value[zeros] === '1') zeros += 1;
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(bytes)]);
}
function account(owner: string, length: number, offsets: Array<[number, string]>) {
  const data = Buffer.alloc(length);
  Buffer.from([247,237,227,245,215,195,222,70]).copy(data);
  for (const [offset, key] of offsets) encodeBase58(key).copy(data, offset);
  return { owner, executable: false, data: [data.toString('base64'), 'base64'] as [string, string] };
}

test('decodes a LaunchLab PoolState only for its expected base mint', () => {
  const value = account(launchLab, 429, [[205,mint],[237,quote],[269,mint],[301,quote]]);
  assert.deepEqual(decodeLaunchLabPool(value, mint), {
    baseMint: mint, quoteMint: quote, baseVault: mint, quoteVault: quote
  });
  assert.equal(decodeLaunchLabPool(value, quote), null);
  assert.equal(decodeLaunchLabPool({ ...value, owner: cpmm }, mint), null);
});

test('decodes Raydium CPMM token order in either direction', () => {
  const value = account(cpmm, 637, [[72,mint],[104,quote],[168,mint],[200,quote]]);
  assert.deepEqual(decodeRaydiumCpmmPool(value, mint), {
    baseMint: mint, quoteMint: quote, baseVault: mint, quoteVault: quote
  });
  const reversed = account(cpmm, 637, [[72,quote],[104,mint],[168,quote],[200,mint]]);
  assert.deepEqual(decodeRaydiumCpmmPool(reversed, mint), {
    baseMint: mint, quoteMint: quote, baseVault: mint, quoteVault: quote
  });
});

test('rejects malformed, wrong-owner, and unrelated pool accounts', () => {
  const value = account(cpmm, 637, [[72,mint],[104,quote],[168,mint],[200,quote]]);
  assert.equal(decodeRaydiumCpmmPool({ ...value, owner: launchLab }, mint), null);
  assert.equal(decodeRaydiumCpmmPool({ ...value, data: ['AAAA', 'base64'] }, mint), null);
  assert.equal(decodeRaydiumCpmmPool(value, 'Vote111111111111111111111111111111111111111'), null);
});
