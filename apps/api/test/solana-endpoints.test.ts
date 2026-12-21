import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveSolanaWebSocketUrl } from '../src/solana-endpoints.js';

test('derives authenticated QuickNode WSS URL from HTTPS base URL and token', () => {
  assert.equal(
    resolveSolanaWebSocketUrl('https://example.solana-mainnet.quiknode.pro/', undefined, 'secret-token'),
    'wss://example.solana-mainnet.quiknode.pro/secret-token/'
  );
});

test('derives public WSS URL when no token is configured', () => {
  assert.equal(
    resolveSolanaWebSocketUrl('https://api.mainnet-beta.solana.com'),
    'wss://api.mainnet-beta.solana.com/'
  );
});

test('preserves an explicitly configured WSS URL', () => {
  assert.equal(
    resolveSolanaWebSocketUrl('https://example.quiknode.pro/', 'wss://custom.example/token/'),
    'wss://custom.example/token/'
  );
});

test('rejects non-HTTP endpoint schemes', () => {
  assert.throws(() => resolveSolanaWebSocketUrl('wss://example.quiknode.pro/'), /http or https/);
});
