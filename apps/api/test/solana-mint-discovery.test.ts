import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractMintInitializations,
  classifyMintSupply,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '../src/solana-mint-discovery.js';

const mint = 'So11111111111111111111111111111111111111112';
const authority = '11111111111111111111111111111111';
const creator = 'Vote111111111111111111111111111111111111111';

type ParsedTx = NonNullable<Parameters<typeof extractMintInitializations>[0]>;

function transaction(programId: string, type = 'initializeMint', launchpad?: { programId: string; type: string }): ParsedTx {
  return {
    blockTime: 1_765_000_000,
    transaction: {
      message: {
        accountKeys: [{ pubkey: creator, signer: true }, { pubkey: authority, signer: false }],
        instructions: [
          ...(launchpad ? [{ programId: launchpad.programId, parsed: { type: launchpad.type } }] : []),
          {
            programId,
            parsed: {
              type,
              info: { mint, mintAuthority: authority, freezeAuthority: null, decimals: 6 }
            }
          }
        ]
      }
    },
    meta: { err: null, innerInstructions: [] }
  };
}

test('discovers standard SPL Token mint initialization', () => {
  const [result] = extractMintInitializations(transaction(SPL_TOKEN_PROGRAM_ID));
  assert.ok(result);
  assert.equal(result.mint, mint);
  assert.equal(result.tokenProgramId, SPL_TOKEN_PROGRAM_ID);
  assert.equal(result.mintAuthority, authority);
  assert.equal(result.freezeAuthority, null);
  assert.equal(result.decimals, 6);
  assert.equal(result.transactionSigner, creator);
  assert.equal(result.launchSource, 'unknown');
});

test('discovers Token-2022 mint initialization without guessing launch source', () => {
  const tx = transaction(TOKEN_2022_PROGRAM_ID);
  const [result] = extractMintInitializations(tx);
  assert.ok(result);
  assert.equal(result.tokenProgramId, TOKEN_2022_PROGRAM_ID);
  assert.equal(result.launchSource, 'unknown');
});

test('ignores failed transactions and non-initialization token instructions', () => {
  const failed = transaction(SPL_TOKEN_PROGRAM_ID);
  failed.meta!.err = { InstructionError: [0, 'Custom'] };
  assert.deepEqual(extractMintInitializations(failed), []);
  assert.deepEqual(extractMintInitializations(transaction(SPL_TOKEN_PROGRAM_ID, 'transfer')), []);
});

test('ignores invalid decimals and instructions from unrelated programs', () => {
  const invalid = transaction(SPL_TOKEN_PROGRAM_ID);
  invalid.transaction!.message!.instructions![0].parsed!.info!.decimals = 256;
  assert.deepEqual(extractMintInitializations(invalid), []);
  assert.deepEqual(extractMintInitializations(transaction(authority)), []);
});

test('extracts mint initialization from inner instructions', () => {
  const tx = transaction(SPL_TOKEN_PROGRAM_ID);
  tx.transaction!.message!.instructions = [];
  tx.meta!.innerInstructions = [{
    instructions: [{
      programId: SPL_TOKEN_PROGRAM_ID,
      parsed: {
        type: 'initializeMint2',
        info: { mint, mintAuthority: authority, freezeAuthority: authority, decimals: 9 }
      }
    }]
  }];
  const [result] = extractMintInitializations(tx);
  assert.ok(result);
  assert.equal(result.freezeAuthority, authority);
  assert.equal(result.decimals, 9);
});

test('classifies mint supply only when raw amount and decimals validate', () => {
  assert.equal(classifyMintSupply({ value: { amount: '1000000', decimals: 6 } }, 6), 'positive');
  assert.equal(classifyMintSupply({ value: { amount: '0', decimals: 6 } }, 6), 'zero');
  assert.equal(classifyMintSupply({ value: { amount: 'not-a-number', decimals: 6 } }, 6), 'unavailable');
  assert.equal(classifyMintSupply({ value: { amount: '100', decimals: 9 } }, 6), 'unavailable');
  assert.equal(classifyMintSupply(null, 6), 'unavailable');
});

test('attributes supported launchpad only when its exact create instruction accompanies mint initialization', () => {
  const raydium = transaction(SPL_TOKEN_PROGRAM_ID, 'initializeMint', {
    programId: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj', type: 'initializeV2'
  });
  assert.equal(extractMintInitializations(raydium)[0]?.launchSource, 'raydium_launchlab');

  const meteora = transaction(TOKEN_2022_PROGRAM_ID, 'initializeMint2', {
    programId: 'dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN', type: 'initializeVirtualPoolWithSplToken'
  });
  assert.equal(extractMintInitializations(meteora)[0]?.launchSource, 'meteora_dbc');

  const moonshot = transaction(SPL_TOKEN_PROGRAM_ID, 'initializeMint', {
    programId: 'MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG', type: 'tokenMint'
  });
  assert.equal(extractMintInitializations(moonshot)[0]?.launchSource, 'moonshot');
});

test('leaves launch source unknown for unrecognized or ambiguous launch instructions', () => {
  const unknown = transaction(SPL_TOKEN_PROGRAM_ID, 'initializeMint', {
    programId: authority, type: 'create'
  });
  assert.equal(extractMintInitializations(unknown)[0]?.launchSource, 'unknown');

  const ambiguous = transaction(SPL_TOKEN_PROGRAM_ID, 'initializeMint', {
    programId: 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj', type: 'initializeV2'
  });
  ambiguous.transaction!.message!.instructions!.push({
    programId: 'MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG',
    parsed: { type: 'tokenMint' }
  });
  assert.equal(extractMintInitializations(ambiguous)[0]?.launchSource, 'unknown');
});
