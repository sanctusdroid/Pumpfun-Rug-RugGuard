import { findPumpCreateEvents, PUMP_PROGRAM_ID } from './pump-event.js';
import type { Pool } from 'pg';
import { assessAndPersistLaunch, SolanaEvidenceRpc } from './solana-evidence.js';

interface IndexerConfig {
  httpUrl: string;
  wsUrl: string;
  programId?: string;
  commitment?: 'confirmed' | 'finalized';
}
interface RpcTransaction {
  blockTime: number | null;
  meta: { err: unknown; logMessages: string[] | null } | null;
}
interface LogsNotification {
  context: { slot: number };
  value: { signature: string; err: unknown; logs: string[] };
}

export class PumpLaunchIndexer {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private requestId = 1;
  private reconnectAttempt = 0;
  private readonly inFlight = new Set<string>();
  private readonly programId: string;
  private readonly commitment: 'confirmed' | 'finalized';
  private readonly evidenceRpc: SolanaEvidenceRpc;

  constructor(private readonly pool: Pool, private readonly config: IndexerConfig) {
    this.programId = config.programId ?? PUMP_PROGRAM_ID;
    this.commitment = config.commitment ?? 'confirmed';
    this.evidenceRpc = new SolanaEvidenceRpc(config.httpUrl);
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
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Indexer stopping');
  }

  private connect(): void {
    if (this.stopped) return;
    const socket = new WebSocket(this.config.wsUrl);
    this.socket = socket;
    socket.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      socket.send(JSON.stringify({
        jsonrpc: '2.0',
        id: this.requestId++,
        method: 'logsSubscribe',
        params: [{ mentions: [this.programId] }, { commitment: this.commitment }]
      }));
    });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data)) as {
          method?: string;
          params?: { result: LogsNotification };
          error?: { message?: string };
        };
        if (message.error) {
          console.error('Solana logsSubscribe failed:', message.error.message ?? 'unknown error');
          socket.close();
          return;
        }
        if (message.method === 'logsNotification' && message.params) {
          const notification = message.params.result;
          if (notification.value.err !== null) return;
          void this.processNotification(notification).catch((error: unknown) => {
            console.error('Failed to index Pump.fun transaction:', error);
          });
        }
      } catch (error) {
        console.warn('Ignoring malformed Solana WebSocket message:', error);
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
    if (this.inFlight.has(signature)) return;
    this.inFlight.add(signature);
    try {
      const transaction = await this.getTransaction(signature);
      if (!transaction || !transaction.meta || transaction.meta.err !== null) return;
      for (const event of findPumpCreateEvents(transaction.meta.logMessages, this.programId)) {
        await this.pool.query(
          `INSERT INTO launches (
            mint, name, symbol, uri, bonding_curve, user_address, creator, signature,
            slot, block_time, event_timestamp, source_commitment, virtual_token_reserves,
            virtual_sol_reserves, real_token_reserves, token_total_supply, event_data
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb)
          ON CONFLICT DO NOTHING`,
          [
            event.mint, event.name, event.symbol, event.uri, event.bondingCurve, event.user,
            event.creator, signature, notification.context.slot,
            transaction.blockTime === null ? null : new Date(transaction.blockTime * 1000),
            event.timestamp.toString(), this.commitment, event.virtualTokenReserves.toString(),
            event.virtualSolReserves.toString(), event.realTokenReserves.toString(),
            event.tokenTotalSupply.toString(),
            JSON.stringify({ trailingDataBase64: event.trailingDataBase64 })
          ]
        );
        try {
          await assessAndPersistLaunch(this.pool, this.evidenceRpc, {
            mint: event.mint,
            bondingCurve: event.bondingCurve,
            programId: this.programId,
            creator: event.creator
          });
        } catch (error) {
          console.error(`Failed to persist risk evidence for ${event.mint}:`, error);
        }
      }
    } finally {
      this.inFlight.delete(signature);
    }
  }

  private async getTransaction(signature: string): Promise<RpcTransaction | null> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const response = await fetch(this.config.httpUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.requestId++,
          method: 'getTransaction',
          params: [signature, {
            encoding: 'json',
            commitment: this.commitment,
            maxSupportedTransactionVersion: 0
          }]
        })
      });
      if (response.status === 429 || response.status >= 500) {
        if (attempt < 3) {
          const retryAfter = Number(response.headers.get('retry-after'));
          const delay = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter * 1000, 10_000)
            : 500 * (attempt + 1);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
      }
      if (!response.ok) throw new Error(`Solana RPC HTTP ${response.status}`);
      const payload = await response.json() as { result: RpcTransaction | null; error?: { message?: string } };
      if (payload.error) throw new Error(payload.error.message ?? 'Solana getTransaction failed');
      if (payload.result) return payload.result;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
    return null;
  }
}

export function createIndexerFromEnv(pool: Pool): PumpLaunchIndexer | null {
  if (process.env.INDEXER_ENABLED !== 'true') return null;
  const httpUrl = process.env.SOLANA_RPC_HTTP_URL;
  const wsUrl = process.env.SOLANA_RPC_WS_URL;
  if (!httpUrl || !wsUrl) throw new Error('SOLANA_RPC_HTTP_URL and SOLANA_RPC_WS_URL are required when INDEXER_ENABLED=true');
  const commitment = process.env.SOLANA_COMMITMENT === 'finalized' ? 'finalized' : 'confirmed';
  return new PumpLaunchIndexer(pool, {
    httpUrl, wsUrl, programId: process.env.PUMP_PROGRAM_ID || PUMP_PROGRAM_ID, commitment
  });
}
