import { Buffer } from 'node:buffer';
import type { EvidenceRpc } from './solana-evidence.js';

const LAUNCHLAB_PROGRAM_ID = 'LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj';
const RAYDIUM_CPMM_PROGRAM_ID = 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C';
const POOL_DISCRIMINATOR = Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]);
const TOKEN_PROGRAMS = new Set([
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
]);

type Account = {
  owner?: string;
  executable?: boolean;
  data?: [string, string] | {
    program?: string;
    parsed?: { type?: string; info?: Record<string, unknown> };
  };
};
type PoolCandidate = { pubkey?: string; account?: Account };
type PoolState = {
  baseMint: string;
  quoteMint: string;
  baseVault: string;
  quoteVault: string;
  baseTokenProgram?: string;
  quoteTokenProgram?: string;
};
export interface VerifiedPoolEvidence {
  venue: 'raydium_launchlab' | 'raydium_cpmm';
  poolAddress: string;
  baseMint: string;
  quoteMint: string;
  baseReserve: string;
  quoteReserve: string;
}

function decodeBase58(bytes: Uint8Array): string {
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

function encodeBase58(bytes: Uint8Array): string {
  return decodeBase58(bytes);
}

function accountBytes(account: Account | null | undefined, owner: string): Buffer | null {
  if (!account || account.owner !== owner || account.executable || !Array.isArray(account.data)
    || account.data[1] !== 'base64' || typeof account.data[0] !== 'string'
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(account.data[0])) return null;
  return Buffer.from(account.data[0], 'base64');
}

export function decodeLaunchLabPool(account: Account | null, mint: string): PoolState | null {
  const data = accountBytes(account, LAUNCHLAB_PROGRAM_ID);
  // PoolState prefix from the published LaunchLab IDL; appended fields are allowed.
  if (!data || data.length < 333 || !data.subarray(0, 8).equals(POOL_DISCRIMINATOR)) return null;
  const baseMint = decodeBase58(data.subarray(205, 237));
  const quoteMint = decodeBase58(data.subarray(237, 269));
  const baseVault = decodeBase58(data.subarray(269, 301));
  const quoteVault = decodeBase58(data.subarray(301, 333));
  if (baseMint !== mint || baseMint === quoteMint || baseVault === quoteVault) return null;
  return { baseMint, quoteMint, baseVault, quoteVault };
}

export function decodeRaydiumCpmmPool(account: Account | null, mint: string): PoolState | null {
  const data = accountBytes(account, RAYDIUM_CPMM_PROGRAM_ID);
  // PoolState zero-copy prefix through token_1_mint; accept future appended fields.
  if (!data || data.length < 232 || !data.subarray(0, 8).equals(POOL_DISCRIMINATOR)) return null;
  const vault0 = decodeBase58(data.subarray(72, 104));
  const vault1 = decodeBase58(data.subarray(104, 136));
  const mint0 = decodeBase58(data.subarray(168, 200));
  const mint1 = decodeBase58(data.subarray(200, 232));
  if (mint0 === mint1 || vault0 === vault1 || (mint0 !== mint && mint1 !== mint)) return null;
  return mint0 === mint
    ? { baseMint: mint0, quoteMint: mint1, baseVault: vault0, quoteVault: vault1 }
    : { baseMint: mint1, quoteMint: mint0, baseVault: vault1, quoteVault: vault0 };
}

function tokenVault(account: Account | null | undefined, expectedMint: string): { owner: string; amount: bigint } | null {
  if (!account || account.executable || !TOKEN_PROGRAMS.has(account.owner ?? '')
    || Array.isArray(account.data) || !account.data || typeof account.data !== 'object'
    || !['spl-token', 'spl-token-2022'].includes(account.data.program ?? '')
    || account.data.parsed?.type !== 'account' || !account.data.parsed.info) return null;
  const info = account.data.parsed.info;
  const tokenOwner = info.owner;
  const amount = (info.tokenAmount as { amount?: unknown } | undefined)?.amount;
  if (info.mint !== expectedMint || typeof tokenOwner !== 'string'
    || info.state !== 'initialized' || typeof amount !== 'string' || !/^\d+$/.test(amount)) return null;
  return { owner: tokenOwner, amount: BigInt(amount) };
}

async function inspectPools(
  rpc: EvidenceRpc,
  mint: string,
  venue: VerifiedPoolEvidence['venue'],
  programId: string,
  mintOffset: number,
  decode: (account: Account | null, mint: string) => PoolState | null
): Promise<VerifiedPoolEvidence | null> {
  const candidates = await rpc.call<PoolCandidate[]>('getProgramAccounts', [
    programId,
    { commitment: 'confirmed', encoding: 'base64', filters: [
      { memcmp: { offset: 0, bytes: encodeBase58(POOL_DISCRIMINATOR) } },
      { memcmp: { offset: mintOffset, bytes: mint } }
    ] }
  ]);
  if (!Array.isArray(candidates)) return null;
  for (const candidate of candidates.slice(0, 20)) {
    if (typeof candidate.pubkey !== 'string') continue;
    const state = decode(candidate.account ?? null, mint);
    if (!state) continue;
    const vaults = await rpc.call<Array<Account | null>>('getMultipleAccounts', [
      [state.baseVault, state.quoteVault], { encoding: 'jsonParsed', commitment: 'confirmed' }
    ]);
    if (!vaults || vaults.length !== 2) continue;
    const base = tokenVault(vaults[0], state.baseMint);
    const quote = tokenVault(vaults[1], state.quoteMint);
    if (!base || !quote || base.owner !== quote.owner || base.amount <= 0n || quote.amount <= 0n) continue;
    return {
      venue, poolAddress: candidate.pubkey, baseMint: state.baseMint, quoteMint: state.quoteMint,
      baseReserve: base.amount.toString(), quoteReserve: quote.amount.toString()
    };
  }
  return null;
}

export async function findVerifiedNonPumpPool(rpc: EvidenceRpc, mint: string): Promise<VerifiedPoolEvidence | null> {
  // Search LaunchLab's documented PoolState and Raydium CPMM's documented PoolState.
  // A positive, initialized pair of vaults is pool evidence, not proof that a swap route executes.
  const launchLab = await inspectPools(
    rpc, mint, 'raydium_launchlab', LAUNCHLAB_PROGRAM_ID, 205, decodeLaunchLabPool
  );
  if (launchLab) return launchLab;
  const cpmmBase = await inspectPools(
    rpc, mint, 'raydium_cpmm', RAYDIUM_CPMM_PROGRAM_ID, 168, decodeRaydiumCpmmPool
  );
  if (cpmmBase) return cpmmBase;
  return inspectPools(
    rpc, mint, 'raydium_cpmm', RAYDIUM_CPMM_PROGRAM_ID, 200, decodeRaydiumCpmmPool
  );
}
