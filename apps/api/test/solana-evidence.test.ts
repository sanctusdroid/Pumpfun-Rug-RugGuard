import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectSolanaRiskFeatures, SOLANA_TOKEN_PROGRAMS, type EvidenceRpc } from '../src/solana-evidence.js';

const mint = 'Mint111111111111111111111111111111111111';
const programId = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

class MockRpc implements EvidenceRpc {
  constructor(private readonly values: Record<string, unknown>) {}
  async call<T>(method: string): Promise<T | null> {
    return (this.values[method] ?? null) as T | null;
  }
}

function mintAccount(mintAuthority: unknown = null, freezeAuthority: unknown = null) {
  return {
    owner: SOLANA_TOKEN_PROGRAMS.TOKEN_PROGRAM,
    executable: false,
    data: { program: 'spl-token', parsed: { type: 'mint', info: { mintAuthority, freezeAuthority } } }
  };
}

function tokenAccount(owner: string, tokenMint = mint) {
  return {
    owner: SOLANA_TOKEN_PROGRAMS.TOKEN_PROGRAM,
    executable: false,
    data: { program: 'spl-token', parsed: { type: 'account', info: { owner, mint: tokenMint } } }
  };
}

const curve = {
  owner: programId,
  lamports: 1_000_000,
  executable: false,
  data: ['AQID', 'base64'] as [string, string]
};

test('verifies mint and freeze authority from parsed SPL mint account data', async () => {
  const rpc = new MockRpc({
    getAccountInfo: mintAccount(null, 'FreezeAuthority111111111111111111111111'),
    getTokenSupply: { amount: '1000' },
    getTokenLargestAccounts: [],
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: 'Curve1111111111111111111111111111111111', programId });
  assert.equal(result.mintAuthorityRevoked, true);
  assert.equal(result.freezeAuthorityRevoked, false);
  assert.equal(result.holderConcentrationPct, null);
  assert.equal(result.creatorHistoryClear, null);
  assert.equal(result.tradingDistributionHealthy, null);
});

test('aggregates token accounts by wallet only when largest-account data covers total supply', async () => {
  const rpc = new MockRpc({
    getAccountInfo: mintAccount(),
    getTokenSupply: { amount: '1000' },
    getTokenLargestAccounts: [
      { address: 'TokenAccountA1111111111111111111111111111', amount: '400' },
      { address: 'TokenAccountB1111111111111111111111111111', amount: '350' },
      { address: 'TokenAccountC1111111111111111111111111111', amount: '250' }
    ],
    getMultipleAccounts: [
      tokenAccount('WalletA11111111111111111111111111111111'),
      tokenAccount('WalletA11111111111111111111111111111111'),
      tokenAccount('WalletB11111111111111111111111111111111')
    ],
    getAccountInfo: mintAccount()
  });
  // The test mock returns the same account-info response for both requests.
  rpc.call = async <T>(method: string, params: unknown[]): Promise<T | null> => {
    if (method === 'getAccountInfo' && (params[0] as string).startsWith('Curve')) return curve as T;
    return ({
      getAccountInfo: mintAccount(),
      getTokenSupply: { amount: '1000' },
      getTokenLargestAccounts: [
        { address: 'TokenAccountA1111111111111111111111111111', amount: '400' },
        { address: 'TokenAccountB1111111111111111111111111111', amount: '350' },
        { address: 'TokenAccountC1111111111111111111111111111', amount: '250' }
      ],
      getMultipleAccounts: [
        tokenAccount('WalletA11111111111111111111111111111111'),
        tokenAccount('WalletA11111111111111111111111111111111'),
        tokenAccount('WalletB11111111111111111111111111111111')
      ]
    }[method] ?? null) as T | null;
  };
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: 'Curve1111111111111111111111111111111111', programId });
  assert.equal(result.holderConcentrationPct, 75);
  assert.equal(result.liquidityEvidenceVerified, null);
});

test('leaves holder concentration unknown when top token accounts do not cover supply', async () => {
  const rpc = new MockRpc({
    getAccountInfo: mintAccount(),
    getTokenSupply: { amount: '1000' },
    getTokenLargestAccounts: [{ address: 'TokenAccountA1111111111111111111111111111', amount: '600' }],
    getMultipleAccounts: [tokenAccount('WalletA11111111111111111111111111111111')]
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: 'Curve1111111111111111111111111111111111', programId });
  assert.equal(result.holderConcentrationPct, null);
});

test('does not trust token accounts whose parsed mint does not match the requested mint', async () => {
  const rpc = new MockRpc({
    getAccountInfo: mintAccount(),
    getTokenSupply: { amount: '1000' },
    getTokenLargestAccounts: [{ address: 'TokenAccountA1111111111111111111111111111', amount: '1000' }],
    getMultipleAccounts: [tokenAccount('WalletA11111111111111111111111111111111', 'DifferentMint111111111111111111111111111')]
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: 'Curve1111111111111111111111111111111111', programId });
  assert.equal(result.holderConcentrationPct, null);
});

test('does not treat a Pump-owned bonding-curve account as verified liquidity by itself', async () => {
  const rpc = new MockRpc({
    getAccountInfo: curve,
    getTokenSupply: null,
    getTokenLargestAccounts: null
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: 'Curve1111111111111111111111111111111111', programId });
  assert.equal(result.liquidityEvidenceVerified, null);
});
