import type { Pool } from 'pg';
import { SolanaEvidenceRpc } from './solana-evidence.js';

export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';

const TOKEN_PROGRAMS = [SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID] as const;
const IGNORED_PROGRAMS = new Set([
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  '11111111111111111111111111111111',
  'ComputeBudget111111111111111111111111111111',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
]);

interface ParsedInstruction {
  programId?: string;
  program?: string;
  parsed?: {
    type?: string;
    info?: {
      mint?: string;
      mintAuthority?: string;
      freezeAuthority?: string | null;
      decimals?: number;
    };
  };
}

interface ParsedTransaction {
  blockTime: number | null;
  transaction?: {
    message?: {
      accountKeys?: Array<string | { pubkey: string; signer?: boolean }>;
      instructions?: ParsedInstruction[];
    };
  };
  meta?: {
    err: unknown;
    innerInstructions?: Array<{ instructions?: ParsedInstruction[] }>;
  } | null;
}

export type MintSupplyStatus = 'positive' | 'zero' | 'unavailable';

export function classifyMintSupply(response: { value?: { amount?: string; decimals?: number } } | null, expectedDecimals: number): MintSupplyStatus {
  const amount = response?.value?.amount;
  const decimals = response?.value?.decimals;
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)
    || !Number.isInteger(decimals) || decimals !== expectedDecimals) return 'unavailable';
  try { return BigInt(amount) > 0n ? 'positive' : 'zero'; } catch { return 'unavailable'; }
}

export interface MintInitialization {
  mint: string;
  tokenProgramId: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  decimals: number;
  transactionSigner: string | null;
  instructionProgramIds: string[];
  launchSource: 'pump_fun' | 'unknown';
}

function isMintInitialization(instruction: ParsedInstruction): boolean {
  return instruction.parsed?.type === 'initializeMint'
    || instruction.parsed?.type === 'initializeMint2';
}

export function extractMintInitializations(
  transaction: ParsedTransaction | null
): MintInitialization[] {
  if (!transaction?.meta || transaction.meta.err !== null) return [];
  const message = transaction.transaction?.message;
  if (!message) return [];

  const outer = message.instructions ?? [];
  const inner = (transaction.meta.innerInstructions ?? [])
    .flatMap((group) => group.instructions ?? []);
  const instructions = [...outer, ...inner];
  const keys = message.accountKeys ?? [];
  const signer = keys.find((key) => typeof key !== 'string' && key.signer);
  const creator = typeof signer === 'string' ? signer : signer?.pubkey ?? null;
  const programIds = [...new Set(instructions
    .map((instruction) => instruction.programId)
    .filter((id): id is string => typeof id === 'string'))].sort();

  const results: MintInitialization[] = [];
  for (const instruction of instructions) {
    const programId = instruction.programId;
    const info = instruction.parsed?.info;
    if (!programId || !TOKEN_PROGRAMS.includes(programId as typeof TOKEN_PROGRAMS[number])
      || !isMintInitialization(instruction) || !info?.mint
      || !Number.isInteger(info.decimals) || info.decimals! < 0 || info.decimals! > 255) continue;

    results.push({
      mint: info.mint,
      tokenProgramId: programId,
      mintAuthority: typeof info.mintAuthority === 'string' ? info.mintAuthority : null,
      freezeAuthority: typeof info.freezeAuthority === 'string' ? info.freezeAuthority : null,
      decimals: info.decimals!,
      transactionSigner: creator,
      instructionProgramIds: programIds,
      launchSource: programIds.includes(PUMP_PROGRAM_ID) ? 'pump_fun' : 'unknown'
    });
  }
  return results;
}

interface LogsNotification {
  context: { slot: number };
  value: { signature: string; err: unknown; logs: string[] };
}

export class SolanaMintDiscoveryIndexer {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private requestId = 1;
  private reconnectAttempt = 0;
  private readonly inFlight = new Set<string>();
  private readonly rpc: SolanaEvidenceRpc;

  constructor(private readonly pool: Pool, private readonly httpUrl: string, private readonly wsUrl: string) {
    this.rpc = new SolanaEvidenceRpc(httpUrl);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Mint discovery stopping');
  }

  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(this.wsUrl);
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      for (const programId of TOKEN_PROGRAMS) {
        socket.send(JSON.stringify({
          jsonrpc: '2.0',
          id: this.requestId++,
          method: 'logsSubscribe',
          params: [{ mentions: [programId] }, { commitment: 'confirmed' }]
        }));
      }
    });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          method?: string;
          params?: { result: LogsNotification };
          error?: { message?: string };
        };
        if (message.error) {
          console.error('Solana token-program subscription failed:', message.error.message ?? 'unknown error');
          socket.close();
          return;
        }
        if (message.method !== 'logsNotification' || !message.params) return;
        const notification = message.params.result;
        if (notification.value.err !== null) return;
        void this.processNotification(notification).catch((error: unknown) => {
          console.error('Failed to index Solana mint initialization:', error);
        });
      } catch (error) {
        console.warn('Ignoring malformed token-program WebSocket message:', error);
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = null;
      this.scheduleReconnect();
    });
    socket.addEventListener('error', () => socket.close());
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async processNotification(notification: LogsNotification): Promise<void> {
    const signature = notification.value.signature;
    if (!notification.value.logs?.some((line) => /Instruction: InitializeMint2?\b/.test(line))) return;
    if (this.inFlight.has(signature)) return;
    this.inFlight.add(signature);
    try {
      const transaction = await this.rpc.call<ParsedTransaction>('getTransaction', [
        signature,
        { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }
      ]);
      for (const mint of extractMintInitializations(transaction)) {
        let supplyStatus: MintSupplyStatus = 'unavailable';
        try {
          const supply = await this.rpc.call<{ value?: { amount?: string; decimals?: number } }>(
            'getTokenSupply', [mint.mint, { commitment: 'confirmed' }]
          );
          supplyStatus = classifyMintSupply(supply, mint.decimals);
        } catch {
          supplyStatus = 'unavailable';
        }
        await this.pool.query(
          `INSERT INTO token_discoveries (
            mint, token_program_id, mint_authority, freeze_authority, decimals,
            transaction_signer, signature, slot, block_time, launch_source, instruction_program_ids, supply_status
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
          ON CONFLICT (mint) DO NOTHING`,
          [
            mint.mint, mint.tokenProgramId, mint.mintAuthority, mint.freezeAuthority,
            mint.decimals, mint.transactionSigner, signature, notification.context.slot,
            transaction?.blockTime ? new Date(transaction.blockTime * 1000) : null,
            mint.launchSource, JSON.stringify(mint.instructionProgramIds), supplyStatus
          ]
        );
      }
    } finally {
      this.inFlight.delete(signature);
    }
  }
}

export function createMintDiscoveryIndexerFromEnv(pool: Pool): SolanaMintDiscoveryIndexer | null {
  if (process.env.MINT_DISCOVERY_ENABLED !== 'true') return null;
  const httpUrl = process.env.SOLANA_RPC_HTTP_URL;
  const wsUrl = process.env.SOLANA_RPC_WS_URL;
  if (!httpUrl || !wsUrl) {
    throw new Error('SOLANA_RPC_HTTP_URL and SOLANA_RPC_WS_URL are required when MINT_DISCOVERY_ENABLED=true');
  }
  return new SolanaMintDiscoveryIndexer(pool, httpUrl, wsUrl);
}
