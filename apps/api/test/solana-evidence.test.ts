import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessAndPersistLaunch, collectSolanaRiskFeatures, collectTradingDistributionEvidence, collectPumpSwapLiquidityEvidence, decodePumpSwapPool, SolanaEvidenceRpc, SOLANA_TOKEN_PROGRAMS, type EvidenceRpc } from '../src/solana-evidence.js';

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


test('measures recent Pump trading distribution only after a sufficiently large parsed sample', async () => {
  const signatures = Array.from({ length: 20 }, (_, index) => ({ signature: `trade-${index}`, err: null }));
  const rpc = new MockRpc((method, params) => {
    if (method === 'getSignaturesForAddress') return signatures;
    if (method === 'getTransaction') {
      const index = Number(String(params[0]).split('-')[1]);
      const buyer = `BuyerWallet${index % 5}`;
      const seller = `SellerWallet${index % 5}`;
      return {
        meta: {
          err: null,
          logMessages: [`Program ${programId} invoke [1]`],
          preTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '1000' } },
            { accountIndex: 2, mint, owner: buyer, uiTokenAmount: { amount: '0' } }
          ],
          postTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '900' } },
            { accountIndex: 2, mint, owner: buyer, uiTokenAmount: { amount: '100' } }
          ]
        }
      };
    }
    return null;
  });
  const result = await collectTradingDistributionEvidence(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.healthy, true);
  assert.equal(result.sampleSize, 20);
  assert.equal(result.uniqueTraders, 10);
  assert.equal(result.topWalletSharePct, 10);
});

test('keeps trading distribution unknown when fewer than 20 valid Pump transactions are available', async () => {
  const rpc = new MockRpc((method) => method === 'getSignaturesForAddress'
    ? Array.from({ length: 8 }, (_, index) => ({ signature: `trade-${index}`, err: null }))
    : null);
  const result = await collectTradingDistributionEvidence(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.healthy, null);
  assert.equal(result.sampleSize, 0);
  assert.equal(result.uniqueTraders, 0);
});

test('records observed creator launch history without mislabeling it as a clean rug history', async () => {
  const queries: Array<{ sql: string; values?: unknown[] }> = [];
  const fakePool = {
    async query(sql: string, values?: unknown[]) {
      queries.push({ sql, values });
      if (queries.length === 1) {
        return { rows: [{ prior_launches: 3, first_seen_at: '2026-11-01T00:00:00.000Z' }] };
      }
      return { rows: [] };
    }
  };
  const rpc = new MockRpc(() => null);
  await assessAndPersistLaunch(fakePool as never, rpc, {
    mint, bondingCurve: curveAddress, programId, creator: 'Creator11111111111111111111111111111111'
  });
  const persistedInsert = queries.find((query) => query.sql.includes('INSERT INTO risk_assessments'));
  const persistedFeatures = JSON.parse(String(persistedInsert?.values?.[6])) as Record<string, unknown>;
  assert.equal(persistedFeatures.creatorPriorLaunches, 3);
  assert.equal(persistedFeatures.creatorHistorySource, 'indexed_launches_only');
  assert.equal(persistedFeatures.creatorHistoryClear, null);
  assert.equal(persistedFeatures.tradingDistributionHealthy, null);
});


test('flags a concentrated trading sample after minimum evidence coverage is met', async () => {
  const signatures = Array.from({ length: 20 }, (_, index) => ({ signature: `whale-trade-${index}`, err: null }));
  const rpc = new MockRpc((method, params) => {
    if (method === 'getSignaturesForAddress') return signatures;
    if (method === 'getTransaction') {
      const index = Number(String(params[0]).split('-')[2]);
      const seller = `SellerWallet${index}`;
      return {
        meta: {
          err: null,
          logMessages: [`Program ${programId} invoke [1]`],
          preTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '1000' } },
            { accountIndex: 2, mint, owner: 'WhaleWallet', uiTokenAmount: { amount: '0' } }
          ],
          postTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '900' } },
            { accountIndex: 2, mint, owner: 'WhaleWallet', uiTokenAmount: { amount: '100' } }
          ]
        }
      };
    }
    return null;
  });
  const result = await collectTradingDistributionEvidence(rpc, { mint, bondingCurve: curveAddress, programId });
  assert.equal(result.healthy, false);
  assert.equal(result.sampleSize, 20);
  assert.equal(result.topWalletSharePct, 50);
});


const pumpswapProgram = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
function encodeTestKey(bytes: Buffer): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) { const remainder = Number(value % 58n); encoded = alphabet[remainder] + encoded; value /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; encoded = '1' + encoded; }
  return encoded || '1';
}
const poolMint = encodeTestKey(Buffer.alloc(32, 3));
const quoteMint = encodeTestKey(Buffer.alloc(32, 4));
const baseVault = encodeTestKey(Buffer.alloc(32, 5));
const quoteVault = encodeTestKey(Buffer.alloc(32, 6));
const poolAddress = encodeTestKey(Buffer.alloc(32, 7));
const poolAuthority = encodeTestKey(Buffer.alloc(32, 8));

function pumpSwapPoolAccount(options: { owner?: string; discriminator?: number[] } = {}) {
  const data = Buffer.alloc(243);
  data.set(options.discriminator ?? [241, 154, 109, 4, 17, 177, 109, 188], 0);
  data.writeUInt8(254, 8);
  data.writeUInt16LE(0, 9);
  data.set(Buffer.alloc(32, 9), 11); // creator
  data.set(Buffer.alloc(32, 3), 43); // base mint
  data.set(Buffer.alloc(32, 4), 75); // quote mint
  data.set(Buffer.alloc(32, 10), 107); // LP mint
  data.set(Buffer.alloc(32, 5), 139); // base vault
  data.set(Buffer.alloc(32, 6), 171); // quote vault
  data.writeBigUInt64LE(1000n, 203);
  data.set(Buffer.alloc(32, 11), 211); // coin creator
  return { owner: options.owner ?? pumpswapProgram, executable: false, data: [data.toString('base64'), 'base64'] };
}
function pumpSwapVault(tokenMint: string, amount: string, authority = poolAuthority) {
  return {
    owner: SOLANA_TOKEN_PROGRAMS.TOKEN_PROGRAM,
    executable: false,
    data: { program: 'spl-token', parsed: { type: 'account', info: {
      mint: tokenMint, owner: authority, state: 'initialized', tokenAmount: { amount }
    } } }
  };
}

test('decodes PumpSwap pool only from the official program and documented account layout', () => {
  const decoded = decodePumpSwapPool(pumpSwapPoolAccount());
  assert.deepEqual(decoded, { baseMint: poolMint, quoteMint, baseVault, quoteVault });
  assert.equal(decodePumpSwapPool(pumpSwapPoolAccount({ owner: programId })), null);
  assert.equal(decodePumpSwapPool(pumpSwapPoolAccount({ discriminator: [0,0,0,0,0,0,0,0] })), null);
});

test('verifies migrated PumpSwap liquidity from matching initialized vaults with positive reserves', async () => {
  const rpc = new MockRpc((method) => {
    if (method === 'getProgramAccounts') return [{ pubkey: poolAddress, account: pumpSwapPoolAccount() }];
    if (method === 'getMultipleAccounts') return [
      pumpSwapVault(poolMint, '2500000'), pumpSwapVault(quoteMint, '900000000')
    ];
    return null;
  });
  const result = await collectPumpSwapLiquidityEvidence(rpc, poolMint);
  assert.equal(result.verified, true);
  assert.equal(result.poolAddress, poolAddress);
  assert.equal(result.quoteMint, quoteMint);
  assert.equal(result.baseReserve, '2500000');
  assert.equal(result.quoteReserve, '900000000');
});

test('keeps PumpSwap liquidity unknown when vault mint or authority validation fails', async () => {
  for (const vaults of [
    [pumpSwapVault(quoteMint, '100'), pumpSwapVault(quoteMint, '200')],
    [pumpSwapVault(poolMint, '100'), pumpSwapVault(quoteMint, '200', encodeTestKey(Buffer.alloc(32, 12)))]
  ]) {
    const rpc = new MockRpc((method) => method === 'getProgramAccounts'
      ? [{ pubkey: poolAddress, account: pumpSwapPoolAccount() }]
      : method === 'getMultipleAccounts' ? vaults : null);
    const result = await collectPumpSwapLiquidityEvidence(rpc, poolMint);
    assert.equal(result.verified, null);
  }
});

test('does not verify PumpSwap pools with zero base or quote reserves', async () => {
  const rpc = new MockRpc((method) => method === 'getProgramAccounts'
    ? [{ pubkey: poolAddress, account: pumpSwapPoolAccount() }]
    : method === 'getMultipleAccounts'
      ? [pumpSwapVault(poolMint, '0'), pumpSwapVault(quoteMint, '900')]
      : null);
  const result = await collectPumpSwapLiquidityEvidence(rpc, poolMint);
  assert.equal(result.verified, false);
  assert.equal(result.baseReserve, '0');
});


test('includes validated PumpSwap pool swaps in the graduated-token trading sample', async () => {
  const pumpSignatures = Array.from({ length: 10 }, (_, index) => ({ signature: `curve-${index}`, err: null }));
  const swapSignatures = Array.from({ length: 10 }, (_, index) => ({ signature: `swap-${index}`, err: null }));
  const calls: string[] = [];
  const rpc = new MockRpc((method, params) => {
    if (method === 'getSignaturesForAddress') {
      const address = String(params[0]);
      calls.push(address);
      return address === curveAddress ? pumpSignatures : swapSignatures;
    }
    if (method === 'getTransaction') {
      const signature = String(params[0]);
      const index = Number(signature.split('-')[1]);
      const buyer = `BuyerWallet${index % 5}`;
      const seller = `SellerWallet${index % 5}`;
      const program = signature.startsWith('swap-') ? pumpswapProgram : programId;
      return {
        meta: {
          err: null,
          logMessages: [`Program ${program} invoke [1]`],
          preTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '1000' } },
            { accountIndex: 2, mint, owner: buyer, uiTokenAmount: { amount: '0' } }
          ],
          postTokenBalances: [
            { accountIndex: 1, mint, owner: seller, uiTokenAmount: { amount: '900' } },
            { accountIndex: 2, mint, owner: buyer, uiTokenAmount: { amount: '100' } }
          ]
        }
      };
    }
    return null;
  });
  const result = await collectTradingDistributionEvidence(rpc, {
    mint, bondingCurve: curveAddress, programId, pumpSwapPool: poolAddress
  });
  assert.deepEqual(calls.sort(), [curveAddress, poolAddress].sort());
  assert.equal(result.healthy, true);
  assert.equal(result.sampleSize, 20);
  assert.deepEqual(result.venues, ['pump_bonding_curve', 'pumpswap_pool']);
});


test('sends QuickNode auth token through the x-token header when configured', async () => {
  let capturedHeaders: Headers | undefined;
  const rpc = new SolanaEvidenceRpc(
    'https://example.solana-mainnet.quiknode.pro/',
    async (_input, init) => {
      capturedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 'getSlot', result: 123 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    },
    { minIntervalMs: 0, maxRetries: 0, authToken: 'test-auth-token' }
  );
  assert.equal(await rpc.call<number>('getSlot', []), 123);
  assert.equal(capturedHeaders?.get('x-token'), 'test-auth-token');
});
