import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectSolanaRiskFeatures, SOLANA_TOKEN_PROGRAMS, type EvidenceRpc } from '../src/solana-evidence.js';

const mint = 'Mint111111111111111111111111111111111111';
const curveAddress = 'Curve1111111111111111111111111111111111';
const programId = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

class MockRpc implements EvidenceRpc {
  constructor(private readonly resolver: Record<string, unknown> | ((method: string, params: unknown[]) => unknown)) {}
  async call<T>(method: string, params: unknown[]): Promise<T | null> {
    const value = typeof this.resolver === 'function' ? this.resolver(method, params) : this.resolver[method];
    return (value ?? null) as T | null;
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
  data: ['AQID', 'base64']
};

test('verifies mint and freeze authority from parsed SPL mint account data', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount(null, 'FreezeAuthority111111111111111111111111') : curve;
    if (method === 'getTokenSupply') return { amount: '1000' };
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.mintAuthorityRevoked, true);
  assert.equal(result.freezeAuthorityRevoked, false);
  assert.equal(result.holderConcentrationPct, null);
  assert.equal(result.creatorHistoryClear, null);
  assert.equal(result.tradingDistributionHealthy, null);
});

test('aggregates token accounts by wallet only when largest-account data covers total supply', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curve;
    if (method === 'getTokenSupply') return { amount: '1000' };
    if (method === 'getTokenLargestAccounts') return [
      { address: 'TokenAccountA1111111111111111111111111111', amount: '400' },
      { address: 'TokenAccountB1111111111111111111111111111', amount: '350' },
      { address: 'TokenAccountC1111111111111111111111111111', amount: '250' }
    ];
    if (method === 'getMultipleAccounts') return [
      tokenAccount('WalletA11111111111111111111111111111111'),
      tokenAccount('WalletA11111111111111111111111111111111'),
      tokenAccount('WalletB11111111111111111111111111111111')
    ];
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.holderConcentrationPct, 75);
  assert.equal(result.liquidityEvidenceVerified, null);
});

test('leaves holder concentration unknown when top token accounts do not cover supply', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curve;
    if (method === 'getTokenSupply') return { amount: '1000' };
    if (method === 'getTokenLargestAccounts') return [{ address: 'TokenAccountA1111111111111111111111111111', amount: '600' }];
    if (method === 'getMultipleAccounts') return [tokenAccount('WalletA11111111111111111111111111111111')];
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.holderConcentrationPct, null);
});

test('does not trust token accounts whose parsed mint does not match the requested mint', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curve;
    if (method === 'getTokenSupply') return { amount: '1000' };
    if (method === 'getTokenLargestAccounts') return [{ address: 'TokenAccountA1111111111111111111111111111', amount: '1000' }];
    if (method === 'getMultipleAccounts') return [tokenAccount('WalletA11111111111111111111111111111111', 'DifferentMint111111111111111111111111111')];
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.holderConcentrationPct, null);
});

test('does not treat a Pump-owned bonding-curve account as verified liquidity by itself', async () => {
  const rpc = new MockRpc((method) => method === 'getAccountInfo' ? curve : null);
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.liquidityEvidenceVerified, null);
});

test('rounds holder concentration upward so values just above 35% cannot pass the threshold', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curve;
    if (method === 'getTokenSupply') return { amount: '1000000' };
    if (method === 'getTokenLargestAccounts') return [
      { address: 'TokenAccountA1111111111111111111111111111', amount: '350001' },
      { address: 'TokenAccountB1111111111111111111111111111', amount: '350000' },
      { address: 'TokenAccountC1111111111111111111111111111', amount: '299999' }
    ];
    if (method === 'getMultipleAccounts') return [
      tokenAccount('WalletA11111111111111111111111111111111'),
      tokenAccount('WalletB11111111111111111111111111111111'),
      tokenAccount('WalletC11111111111111111111111111111111')
    ];
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.holderConcentrationPct, 35.01);
});

test('rejects parsed token-account data when the outer account owner is not the SPL program', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curve;
    if (method === 'getTokenSupply') return { amount: '1000' };
    if (method === 'getTokenLargestAccounts') return [{ address: 'TokenAccountA1111111111111111111111111111', amount: '1000' }];
    if (method === 'getMultipleAccounts') return [{
      ...tokenAccount('WalletA11111111111111111111111111111111'),
      owner: '11111111111111111111111111111111'
    }];
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.holderConcentrationPct, null);
});

function bondingCurveAccount(options: { owner?: string; realSol?: bigint; realTokens?: bigint; supply?: bigint; complete?: boolean; discriminator?: number[] } = {}) {
  const data = Buffer.alloc(81);
  data.set(options.discriminator ?? [23, 183, 248, 55, 96, 216, 172, 96], 0);
  data.writeBigUInt64LE(options.realTokens ?? 500n, 24);
  data.writeBigUInt64LE(options.realSol ?? 2_000_000_000n, 32);
  data.writeBigUInt64LE(options.supply ?? 1000n, 40);
  data.writeUInt8(options.complete ? 1 : 0, 48);
  return { owner: options.owner ?? programId, executable: false, lamports: 1_000_000, data: [data.toString('base64'), 'base64'] };
}

test('verifies positive live Pump bonding-curve reserves as liquidity evidence', async () => {
  const rpc = new MockRpc((method, params) => {
    if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : bondingCurveAccount();
    if (method === 'getTokenSupply') return { amount: '1000' };
    return null;
  });
  const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.liquidityEvidenceVerified, true);
});

test('does not mark an empty or completed bonding curve as verified liquidity', async () => {
  for (const curveState of [bondingCurveAccount({ realSol: 0n }), bondingCurveAccount({ complete: true })]) {
    const rpc = new MockRpc((method, params) => {
      if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curveState;
      if (method === 'getTokenSupply') return { amount: '1000' };
      return null;
    });
    const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
    assert.equal(result.liquidityEvidenceVerified, false);
  }
});

test('keeps liquidity unknown for wrong-owner, malformed, or supply-mismatched curve accounts', async () => {
  const invalidCurves = [
    bondingCurveAccount({ owner: '11111111111111111111111111111111' }),
    bondingCurveAccount({ discriminator: [0, 0, 0, 0, 0, 0, 0, 0] }),
    bondingCurveAccount({ supply: 999n })
  ];
  for (const curveState of invalidCurves) {
    const rpc = new MockRpc((method, params) => {
      if (method === 'getAccountInfo') return params[0] === mint ? mintAccount() : curveState;
      if (method === 'getTokenSupply') return { amount: '1000' };
      return null;
    });
    const result = await collectSolanaRiskFeatures(rpc, { mint, bondingCurve: curveAddress, programId });
    assert.equal(result.liquidityEvidenceVerified, null);
  }
});
