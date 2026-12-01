import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CREATE_EVENT_DISCRIMINATOR, decodePumpCreateEvent, findPumpCreateEvents } from '../src/pump-event.js';

function borshString(value: string): Buffer {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function pubkey(byte: number): Buffer {
  return Buffer.alloc(32, byte);
}

function u64(value: bigint): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer;
}

function sampleEvent(): string {
  const timestamp = Buffer.alloc(8);
  timestamp.writeBigInt64LE(1_765_000_000n);
  return Buffer.concat([
    CREATE_EVENT_DISCRIMINATOR,
    borshString('Test Coin'),
    borshString('TEST'),
    borshString('https://example.test/metadata.json'),
    pubkey(1), pubkey(2), pubkey(3), pubkey(4), timestamp,
    u64(1_000_000n), u64(2_000_000n), u64(3_000_000n), u64(1_000_000_000n)
  ]).toString('base64');
}

test('decodes a Pump.fun CreateEvent with the documented Borsh field order', () => {
  const event = decodePumpCreateEvent(sampleEvent());
  assert.ok(event);
  assert.equal(event.name, 'Test Coin');
  assert.equal(event.symbol, 'TEST');
  assert.ok(event.mint.length >= 32 && event.mint.length <= 44);
  assert.ok(event.bondingCurve.length >= 32 && event.bondingCurve.length <= 44);
  assert.equal(event.timestamp, 1_765_000_000n);
  assert.equal(event.virtualSolReserves, 2_000_000n);
  assert.equal(event.tokenTotalSupply, 1_000_000_000n);
});

test('ignores unrelated event discriminators and malformed payloads', () => {
  assert.equal(decodePumpCreateEvent(Buffer.from('unrelated').toString('base64')), null);
  assert.equal(decodePumpCreateEvent('not base64'), null);
  assert.equal(decodePumpCreateEvent(''), null);
});

test('extracts only matching CreateEvent records from program data logs', () => {
  const events = findPumpCreateEvents([
    'Program 11111111111111111111111111111111 invoke [1]',
    `Program data: ${sampleEvent()}`,
    'Program 11111111111111111111111111111111 success',
    `Program ${'6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'} invoke [1]`,
    'Program log: Instruction: CreateV2',
    `Program data: ${sampleEvent()}`,
    'Program 11111111111111111111111111111111 invoke [2]',
    `Program data: ${sampleEvent()}`,
    'Program 11111111111111111111111111111111 success',
    'Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P success'
  ]);
  assert.equal(events.length, 1);
  assert.equal(events[0].symbol, 'TEST');
});
