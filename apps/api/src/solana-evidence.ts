import { Buffer } from 'node:buffer';
import type { Pool } from 'pg';
import type { RiskFeatures } from './risk.js';
import { persistRiskAssessment } from './risk-pipeline.js';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

type RpcAccount = {
  owner?: string;
  executable?: boolean;
  lamports?: number;
  data?: { program?: string; parsed?: { type?: string; info?: Record<string, unknown> } } | [string, string];
};
type RpcResponse<T> = { result?: { value?: T } | T; error?: { code?: number; message?: string } };
type RpcGate = { tail: Promise<void>; nextStartAt: number };
const rpcGates = new Map<string, RpcGate>();

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scheduledRpcFetch(
  endpoint: string,
  fetcher: typeof fetch,
  init: RequestInit,
  minIntervalMs: number
): Promise<Response> {
  let gate = rpcGates.get(endpoint);
  if (!gate) {
    gate = { tail: Promise.resolve(), nextStartAt: 0 };
    rpcGates.set(endpoint, gate);
  }
  const currentGate = gate;
  const task = currentGate.tail.then(async () => {
    const delay = Math.max(0, currentGate.nextStartAt - Date.now());
    if (delay > 0) await wait(delay);
    currentGate.nextStartAt = Date.now() + minIntervalMs;
    return fetcher(endpoint, init);
  });
  currentGate.tail = task.then(() => undefined, () => undefined);
  return task;
}

function retryAfterMs(response: Response, attempt: number): number {
  const header = response.headers.get('retry-after');
  const seconds = header === null ? NaN : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5_000);
  return Math.min(250 * 2 ** attempt, 5_000);
}
type TokenBalance = {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
};
type TradingTransaction = {
  meta?: {
    err?: unknown;
    logMessages?: string[] | null;
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
  } | null;
};
type SignatureInfo = { signature?: string; err?: unknown };

export interface EvidenceRpc {
  call<T>(method: string, params: unknown[]): Promise<T | null>;
}

export class SolanaEvidenceRpc implements EvidenceRpc {
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly authToken: string | undefined;

  constructor(
    private readonly endpoint: string,
    private readonly fetcher: typeof fetch = fetch,
    options: { minIntervalMs?: number; maxRetries?: number; authToken?: string } = {}
  ) {
    const configuredInterval = Number(process.env.SOLANA_RPC_MIN_INTERVAL_MS ?? 200);
    const configuredRetries = Number(process.env.SOLANA_RPC_MAX_RETRIES ?? 2);
    this.minIntervalMs = options.minIntervalMs
      ?? (Number.isFinite(configuredInterval) && configuredInterval >= 0 ? Math.min(configuredInterval, 5_000) : 200);
    this.maxRetries = options.maxRetries
      ?? (Number.isInteger(configuredRetries) && configuredRetries >= 0 ? Math.min(configuredRetries, 5) : 2);
    this.authToken = options.authToken ?? process.env.SOLANA_RPC_AUTH_TOKEN;
  }

  async call<T>(method: string, params: unknown[]): Promise<T | null> {
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const response = await scheduledRpcFetch(this.endpoint, this.fetcher, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(this.authToken ? { 'x-token': this.authToken } : {})
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
          signal: AbortSignal.timeout(8_000)
        }, this.minIntervalMs);

        if (!response.ok) {
          const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          if (retryable && attempt < this.maxRetries) {
            await wait(retryAfterMs(response, attempt));
            continue;
          }
          return null;
        }

        const payload = await response.json() as RpcResponse<T>;
        if (payload.error) {
          const retryable = payload.error.code === -32005
            || /rate.?limit|too many requests/i.test(payload.error.message ?? '');
          if (retryable && attempt < this.maxRetries) {
            await wait(Math.min(250 * 2 ** attempt, 5_000));
            continue;
          }
          return null;
        }
        if (payload.result === undefined || payload.result === null) return null;
        const result = payload.result;
        if (typeof result === 'object' && result !== null && 'value' in result) {
          return (result as { value?: T }).value ?? null;
        }
        return result as T;
      } catch {
        if (attempt >= this.maxRetries) return null;
        await wait(Math.min(250 * 2 ** attempt, 5_000));
      }
    }
    return null;
  }
}

function parsedInfo(account: RpcAccount | null, expectedType: string): Record<string, unknown> | null {
  if (!account || account.executable || !account.data || Array.isArray(account.data)) return null;
  if ((account.data.program !== 'spl-token' && account.data.program !== 'spl-token-2022')
    || account.data.parsed?.type !== expectedType || !account.data.parsed.info) return null;
  const expectedOwner = account.data.program === 'spl-token' ? TOKEN_PROGRAM : TOKEN_2022_PROGRAM;
  if (account.owner !== expectedOwner) return null;
  return account.data.parsed.info;
}


const BONDING_CURVE_DISCRIMINATOR = Buffer.from([23, 183, 248, 55, 96, 216, 172, 96]);

export interface PumpBondingCurveState {
  realTokenReserves: bigint;
  realSolReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
}

export function decodePumpBondingCurve(
  account: RpcAccount | null,
  programId: string
): PumpBondingCurveState | null {
  if (!account || account.owner !== programId || account.executable) return null;
  if (!Array.isArray(account.data) || account.data[1] !== 'base64'
    || typeof account.data[0] !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(account.data[0])) {
    return null;
  }
  const data = Buffer.from(account.data[0], 'base64');
  // The stable prefix through the creator field is 81 bytes. Newer account
  // versions may append fields, so accept longer buffers and decode this prefix.
  if (data.length < 81 || !data.subarray(0, 8).equals(BONDING_CURVE_DISCRIMINATOR)) return null;
  const completeByte = data.readUInt8(48);
  if (completeByte !== 0 && completeByte !== 1) return null;
  return {
    realTokenReserves: data.readBigUInt64LE(24),
    realSolReserves: data.readBigUInt64LE(32),
    tokenTotalSupply: data.readBigUInt64LE(40),
    complete: completeByte === 1
  };
}


const PUMPSWAP_PROGRAM_ID = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const PUMPSWAP_POOL_DISCRIMINATOR = Buffer.from([241, 154, 109, 4, 17, 177, 109, 188]);

function base58Encode(bytes: Uint8Array): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  let encoded = '';
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = alphabet[remainder] + encoded;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    encoded = '1' + encoded;
  }
  return encoded || '1';
}

function decodeBase64Account(data: RpcAccount['data']): Buffer | null {
  if (!Array.isArray(data) || data[1] !== 'base64' || typeof data[0] !== 'string'
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data[0])) return null;
  return Buffer.from(data[0], 'base64');
}

export interface PumpSwapPoolState {
  baseMint: string;
  quoteMint: string;
  baseVault: string;
  quoteVault: string;
}

export function decodePumpSwapPool(account: RpcAccount | null): PumpSwapPoolState | null {
  if (!account || account.owner !== PUMPSWAP_PROGRAM_ID || account.executable) return null;
  const data = decodeBase64Account(account.data);
  // Stable Pool prefix is 243 bytes; accept appended fields from future IDL versions.
  if (!data || data.length < 243 || !data.subarray(0, 8).equals(PUMPSWAP_POOL_DISCRIMINATOR)) return null;
  const baseMint = base58Encode(data.subarray(43, 75));
  const quoteMint = base58Encode(data.subarray(75, 107));
  const baseVault = base58Encode(data.subarray(139, 171));
  const quoteVault = base58Encode(data.subarray(171, 203));
  if (baseMint === quoteMint || baseVault === quoteVault) return null;
  return { baseMint, quoteMint, baseVault, quoteVault };
}

export interface PumpSwapLiquidityEvidence {
  verified: boolean | null;
  poolAddress: string | null;
  quoteMint: string | null;
  baseReserve: string | null;
  quoteReserve: string | null;
}

export async function collectPumpSwapLiquidityEvidence(
  rpc: EvidenceRpc,
  mint: string
): Promise<PumpSwapLiquidityEvidence> {
  const unknown: PumpSwapLiquidityEvidence = {
    verified: null, poolAddress: null, quoteMint: null, baseReserve: null, quoteReserve: null
  };
  const pools = await rpc.call<Array<{ pubkey?: string; account?: RpcAccount }>>('getProgramAccounts', [
    PUMPSWAP_PROGRAM_ID,
    {
      commitment: 'confirmed',
      encoding: 'base64',
      filters: [
        { memcmp: { offset: 0, bytes: base58Encode(PUMPSWAP_POOL_DISCRIMINATOR) } },
        { memcmp: { offset: 43, bytes: mint } }
      ]
    }
  ]);
  if (!Array.isArray(pools) || pools.length === 0) return unknown;

  const candidates = pools.slice(0, 20).flatMap((entry) => {
    if (typeof entry.pubkey !== 'string') return [];
    const state = decodePumpSwapPool(entry.account ?? null);
    return state && state.baseMint === mint ? [{ address: entry.pubkey, state }] : [];
  });
  if (candidates.length === 0) return unknown;

  const vaultAddresses = [...new Set(candidates.flatMap(({ state }) => [state.baseVault, state.quoteVault]))];
  const vaultAccounts = await rpc.call<Array<RpcAccount | null>>('getMultipleAccounts', [
    vaultAddresses, { encoding: 'jsonParsed', commitment: 'confirmed' }
  ]);
  if (!vaultAccounts || vaultAccounts.length !== vaultAddresses.length) return unknown;
  const byAddress = new Map(vaultAddresses.map((address, index) => [address, vaultAccounts[index]]));
  let sawValidPool = false;
  let zeroReserveEvidence: PumpSwapLiquidityEvidence | null = null;

  for (const candidate of candidates) {
    const baseAccount = byAddress.get(candidate.state.baseVault) ?? null;
    const quoteAccount = byAddress.get(candidate.state.quoteVault) ?? null;
    const baseInfo = parsedInfo(baseAccount, 'account');
    const quoteInfo = parsedInfo(quoteAccount, 'account');
    if (!baseInfo || !quoteInfo || baseInfo.mint !== mint || quoteInfo.mint !== candidate.state.quoteMint
      || typeof baseInfo.owner !== 'string' || typeof quoteInfo.owner !== 'string'
      || baseInfo.owner !== quoteInfo.owner
      || baseInfo.state !== 'initialized' || quoteInfo.state !== 'initialized') continue;
    const baseAmount = rawAmount((baseInfo.tokenAmount as { amount?: unknown } | undefined)?.amount);
    const quoteAmount = rawAmount((quoteInfo.tokenAmount as { amount?: unknown } | undefined)?.amount);
    if (baseAmount === null || quoteAmount === null) continue;
    sawValidPool = true;
    const evidence: PumpSwapLiquidityEvidence = {
      verified: baseAmount > 0n && quoteAmount > 0n,
      poolAddress: candidate.address,
      quoteMint: candidate.state.quoteMint,
      baseReserve: baseAmount.toString(),
      quoteReserve: quoteAmount.toString()
    };
    if (evidence.verified) return evidence;
    zeroReserveEvidence = evidence;
  }

  if (pools.length > 20) return unknown;
  return zeroReserveEvidence ?? (sawValidPool ? { ...unknown, verified: false } : unknown);
}

function rawAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
}


export interface TradingDistributionEvidence {
  healthy: boolean | null;
  sampleSize: number | null;
  uniqueTraders: number | null;
  topWalletSharePct: number | null;
  venues: string[];
}

function tokenAmount(balance: TokenBalance | undefined): bigint | null {
  const amount = balance?.uiTokenAmount?.amount;
  return typeof amount === 'string' && /^\d+$/.test(amount) ? BigInt(amount) : null;
}

export async function collectTradingDistributionEvidence(
  rpc: EvidenceRpc,
  args: { mint: string; bondingCurve: string; programId: string; pumpSwapPool?: string | null }
): Promise<TradingDistributionEvidence> {
  const unknown: TradingDistributionEvidence = {
    healthy: null, sampleSize: null, uniqueTraders: null, topWalletSharePct: null, venues: []
  };
  const sources = [
    { address: args.bondingCurve, venue: 'pump_bonding_curve' },
    ...(args.pumpSwapPool ? [{ address: args.pumpSwapPool, venue: 'pumpswap_pool' }] : [])
  ];
  const signatureResults = await Promise.all(sources.map(({ address }) =>
    rpc.call<SignatureInfo[]>('getSignaturesForAddress', [
      address, { limit: 50, commitment: 'confirmed' }
    ])
  ));
  const signatureVenues = new Map<string, Set<string>>();
  for (let i = 0; i < signatureResults.length; i += 1) {
    const signatures = signatureResults[i];
    if (!Array.isArray(signatures)) continue;
    for (const item of signatures.slice(0, 30)) {
      if (!item || item.err !== null || typeof item.signature !== 'string') continue;
      const venues = signatureVenues.get(item.signature) ?? new Set<string>();
      venues.add(sources[i].venue);
      signatureVenues.set(item.signature, venues);
    }
  }
  const candidateSignatures = [...signatureVenues.keys()].map((signature) => ({ signature }));
  if (candidateSignatures.length === 0) return unknown;
  const transactions: Array<TradingTransaction | null> = [];
  // Keep RPC fan-out bounded so a launch cannot trigger dozens of concurrent requests.
  for (let index = 0; index < candidateSignatures.length; index += 5) {
    const batch = candidateSignatures.slice(index, index + 5);
    const results = await Promise.all(batch.map((item) =>
      rpc.call<TradingTransaction>('getTransaction', [
        item.signature, {
          encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0
        }
      ])
    ));
    transactions.push(...results);
  }

  const walletActivity = new Map<string, bigint>();
  let sampleSize = 0;
  const observedVenues = new Set<string>();
  const supportedPrograms = [args.programId, PUMPSWAP_PROGRAM_ID];
  for (let transactionIndex = 0; transactionIndex < transactions.length; transactionIndex += 1) {
    const transaction = transactions[transactionIndex];
    const signature = candidateSignatures[transactionIndex]?.signature;
    const meta = transaction?.meta;
    if (!meta || meta.err !== null || !meta.logMessages?.some((line) =>
      supportedPrograms.some((programId) => line.includes(`Program ${programId} invoke`)))) continue;
    const before = new Map<number, TokenBalance>();
    const after = new Map<number, TokenBalance>();
    for (const balance of meta.preTokenBalances ?? []) {
      if (balance.mint === args.mint) before.set(balance.accountIndex, balance);
    }
    for (const balance of meta.postTokenBalances ?? []) {
      if (balance.mint === args.mint) after.set(balance.accountIndex, balance);
    }
    const indices = new Set([...before.keys(), ...after.keys()]);
    const deltas = new Map<string, bigint>();
    let valid = true;
    for (const index of indices) {
      const prior = before.get(index);
      const next = after.get(index);
      const owner = next?.owner ?? prior?.owner;
      const priorAmount = prior ? tokenAmount(prior) : 0n;
      const nextAmount = next ? tokenAmount(next) : 0n;
      if (!owner || priorAmount === null || nextAmount === null
        || (prior?.owner && next?.owner && prior.owner !== next.owner)) {
        valid = false;
        break;
      }
      if (owner === args.bondingCurve) continue;
      deltas.set(owner, (deltas.get(owner) ?? 0n) + nextAmount - priorAmount);
    }
    if (!valid) continue;
    const activeWallets = [...deltas.entries()].filter(([, delta]) => delta !== 0n);
    if (activeWallets.length < 2) continue;
    sampleSize += 1;
    for (const venue of signatureVenues.get(signature ?? '') ?? []) observedVenues.add(venue);
    for (const [owner, delta] of activeWallets) {
      const magnitude = delta < 0n ? -delta : delta;
      walletActivity.set(owner, (walletActivity.get(owner) ?? 0n) + magnitude);
    }
  }

  if (sampleSize < 20 || walletActivity.size < 5) {
    return { ...unknown, sampleSize, uniqueTraders: walletActivity.size, venues: [...observedVenues].sort() };
  }
  const totalActivity = [...walletActivity.values()].reduce((sum, value) => sum + value, 0n);
  if (totalActivity <= 0n) return { ...unknown, sampleSize, uniqueTraders: walletActivity.size, venues: [...observedVenues].sort() };
  const largestWallet = [...walletActivity.values()].reduce((max, value) => value > max ? value : max, 0n);
  const topWalletSharePct = Number((largestWallet * 10_000n + totalActivity - 1n) / totalActivity) / 100;
  return {
    healthy: topWalletSharePct <= 35,
    sampleSize,
    uniqueTraders: walletActivity.size,
    topWalletSharePct,
    venues: [...observedVenues].sort()
  };
}

export async function collectSolanaRiskFeatures(
  rpc: EvidenceRpc,
  args: { mint: string; bondingCurve: string; programId: string }
): Promise<RiskFeatures> {
  const unknown: RiskFeatures = {
    mintAuthorityRevoked: null,
    freezeAuthorityRevoked: null,
    holderConcentrationPct: null,
    creatorHistoryClear: null,
    liquidityEvidenceVerified: null,
    tradingDistributionHealthy: null
  };

  const [mintAccount, curveAccount, supplyResult, largestResult] = await Promise.all([
    rpc.call<RpcAccount>('getAccountInfo', [args.mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]),
    rpc.call<RpcAccount>('getAccountInfo', [args.bondingCurve, { encoding: 'base64', commitment: 'confirmed' }]),
    rpc.call<{ amount?: string }>('getTokenSupply', [args.mint, { commitment: 'confirmed' }]),
    rpc.call<Array<{ address?: string; amount?: string }>>('getTokenLargestAccounts', [args.mint, { commitment: 'confirmed' }])
  ]);

  if (mintAccount && (mintAccount.owner === TOKEN_PROGRAM || mintAccount.owner === TOKEN_2022_PROGRAM)) {
    const info = parsedInfo(mintAccount, 'mint');
    if (info) {
      if (info.mintAuthority === null || typeof info.mintAuthority === 'string') {
        unknown.mintAuthorityRevoked = info.mintAuthority === null;
      }
      if (info.freezeAuthority === null || typeof info.freezeAuthority === 'string') {
        unknown.freezeAuthorityRevoked = info.freezeAuthority === null;
      }
    }
  }

  const supply = rawAmount(supplyResult?.amount);
  const curveState = decodePumpBondingCurve(curveAccount, args.programId);
  let curveLiquidity: boolean | null = null;
  if (curveState && supply !== null && curveState.tokenTotalSupply === supply) {
    curveLiquidity = !curveState.complete
      && curveState.realSolReserves > 0n
      && curveState.realTokenReserves > 0n;
  }
  const pumpSwap = await collectPumpSwapLiquidityEvidence(rpc, args.mint);
  unknown.pumpSwapPoolAddress = pumpSwap.poolAddress;
  unknown.pumpSwapQuoteMint = pumpSwap.quoteMint;
  unknown.pumpSwapBaseReserve = pumpSwap.baseReserve;
  unknown.pumpSwapQuoteReserve = pumpSwap.quoteReserve;
  // Either active Pump curve reserves or a validated migrated PumpSwap pool can
  // support the liquidity signal. A missing/malformed pool is never a pass.
  unknown.liquidityEvidenceVerified = curveLiquidity === true || pumpSwap.verified === true
    ? true
    : curveLiquidity === false || pumpSwap.verified === false ? false : null;

  // getTokenLargestAccounts returns token accounts, not wallets. Aggregate by the
  // parsed token-account owner and only claim full concentration coverage when
  // the returned accounts account for the entire mint supply.
  if (supply !== null && supply > 0n && largestResult?.length && largestResult.length <= 20
    && largestResult.every((item) => typeof item.address === 'string' && rawAmount(item.amount) !== null)) {
    const addresses = largestResult.map((item) => item.address as string);
    const accounts = await rpc.call<Array<RpcAccount | null>>('getMultipleAccounts', [
      addresses, { encoding: 'jsonParsed', commitment: 'confirmed' }
    ]);
    if (accounts && accounts.length === largestResult.length) {
      const balancesByOwner = new Map<string, bigint>();
      let total = 0n;
      let valid = true;
      for (let i = 0; i < accounts.length; i += 1) {
        const account = accounts[i];
        const info = parsedInfo(account, 'account');
        const amount = rawAmount(largestResult[i].amount);
        if (!info || info.mint !== args.mint || typeof info.owner !== 'string' || amount === null) {
          valid = false;
          break;
        }
        total += amount;
        balancesByOwner.set(info.owner, (balancesByOwner.get(info.owner) ?? 0n) + amount);
      }
      if (valid && total === supply) {
        const largestWallet = [...balancesByOwner.values()].reduce((max, value) => value > max ? value : max, 0n);
        unknown.holderConcentrationPct = Number((largestWallet * 10_000n + supply - 1n) / supply) / 100;
      }
    }
  }

  return unknown;
}

export async function assessAndPersistLaunch(
  pool: Pool,
  rpc: EvidenceRpc,
  args: { mint: string; bondingCurve: string; programId: string; creator?: string }
): Promise<void> {
  const features = await collectSolanaRiskFeatures(rpc, args);
  if (args.creator) {
    const history = await pool.query<{
      prior_launches: number | string;
      first_seen_at: Date | string | null;
    }>(
      `SELECT COUNT(*) FILTER (WHERE mint <> $2)::int AS prior_launches,
              MIN(COALESCE(block_time, TO_TIMESTAMP(event_timestamp))) AS first_seen_at
       FROM launches WHERE creator = $1`,
      [args.creator, args.mint]
    );
    const row = history.rows[0];
    features.creatorPriorLaunches = row ? Number(row.prior_launches) : null;
    features.creatorFirstSeenAt = row?.first_seen_at
      ? new Date(row.first_seen_at).toISOString() : null;
    features.creatorHistorySource = 'indexed_launches_only';
    // Launch counts are not rug outcomes. Never label a creator clear from counts alone.
  }
  const trading = await collectTradingDistributionEvidence(rpc, {
    ...args, pumpSwapPool: features.pumpSwapPoolAddress
  });
  features.tradingDistributionHealthy = trading.healthy;
  features.tradingSampleSize = trading.sampleSize;
  features.tradingUniqueTraders = trading.uniqueTraders;
  features.tradingTopWalletSharePct = trading.topWalletSharePct;
  features.tradingVenues = trading.venues;
  await persistRiskAssessment(pool, args.mint, features);
}

export const SOLANA_TOKEN_PROGRAMS = { TOKEN_PROGRAM, TOKEN_2022_PROGRAM };
