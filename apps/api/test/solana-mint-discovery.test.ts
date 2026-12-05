import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractMintInitializations,
  classifyMintSupply,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  PUMP_PROGRAM_ID
} from '../src/solana-mint-discovery.js';

const mint = 'So11111111111111111111111111111111111111112';
const authority = '11111111111111111111111111111111';
const creator = 'Vote111111111111111111111111111111111111111';

type ParsedTx = NonNullable<Parameters<typeof extractMintInitializations>[0]>;

function transaction(programId: string, type = 'initializeMint'): ParsedTx {
  return {
    blockTime: 1_765_000_000,
    transaction: {
      message: {
        accountKeys: [{ pubkey: creator, signer: true }, { pubkey: authority, signer: false }],
        instructions: [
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

test('discovers Token-2022 mint initialization and labels Pump.fun source', () => {
  const tx = transaction(TOKEN_2022_PROGRAM_ID);
  tx.transaction!.message!.instructions!.push({
    programId: PUMP_PROGRAM_ID,
    parsed: { type: 'create', info: {} }
  });
  const [result] = extractMintInitializations(tx);
  assert.ok(result);
  assert.equal(result.tokenProgramId, TOKEN_2022_PROGRAM_ID);
  assert.equal(result.launchSource, 'pump_fun');
  assert.ok(result.instructionProgramIds.includes(PUMP_PROGRAM_ID));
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
