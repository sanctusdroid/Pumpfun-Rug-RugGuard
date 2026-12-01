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

  const supply = rawAmount(supplyResult?.amount);
  const curveState = decodePumpBondingCurve(curveAccount, args.programId);
  if (curveState && supply !== null && curveState.tokenTotalSupply === supply) {
    // This verifies positive, live SOL/token reserves on the Pump curve. It does
    // not claim that a migrated PumpSwap pool or secondary-market liquidity exists.
    unknown.liquidityEvidenceVerified = !curveState.complete
      && curveState.realSolReserves > 0n
      && curveState.realTokenReserves > 0n;
  }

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
  args: { mint: string; bondingCurve: string; programId: string }
): Promise<void> {
  const features = await collectSolanaRiskFeatures(rpc, args);
  await persistRiskAssessment(pool, args.mint, features);
}

export const SOLANA_TOKEN_PROGRAMS = { TOKEN_PROGRAM, TOKEN_2022_PROGRAM };
