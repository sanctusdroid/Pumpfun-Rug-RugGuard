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
type RpcResponse<T> = { result?: { value: T }; error?: { message?: string } };

export interface EvidenceRpc {
  call<T>(method: string, params: unknown[]): Promise<T | null>;
}

export class SolanaEvidenceRpc implements EvidenceRpc {
  constructor(private readonly endpoint: string, private readonly fetcher: typeof fetch = fetch) {}

  async call<T>(method: string, params: unknown[]): Promise<T | null> {
    try {
      const response = await this.fetcher(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
        signal: AbortSignal.timeout(8_000)
      });
      if (!response.ok) return null;
      const payload = await response.json() as RpcResponse<T>;
      if (payload.error || !payload.result) return null;
      return payload.result.value;
    } catch {
      return null;
    }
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

function rawAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  try { return BigInt(value); } catch { return null; }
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

  if (curveAccount) {
    const rawData = curveAccount.data;
    const hasAccountData = Array.isArray(rawData) && typeof rawData[0] === 'string' && rawData[0].length > 0;
    // Account ownership/existence alone does not prove usable liquidity. Keep this
    // unknown until the Pump bonding-curve state and real reserves are decoded.
    if (curveAccount.owner !== args.programId || Number(curveAccount.lamports ?? 0) <= 0 || !hasAccountData) {
      unknown.liquidityEvidenceVerified = false;
    }
  }

  // getTokenLargestAccounts returns token accounts, not wallets. Aggregate by the
  // parsed token-account owner and only claim full concentration coverage when
  // the returned accounts account for the entire mint supply.
  const supply = rawAmount(supplyResult?.amount);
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
  args: { mint: string; bondingCurve: string; programId: string }
): Promise<void> {
  const features = await collectSolanaRiskFeatures(rpc, args);
  await persistRiskAssessment(pool, args.mint, features);
}

export const SOLANA_TOKEN_PROGRAMS = { TOKEN_PROGRAM, TOKEN_2022_PROGRAM };
