import type { Pool } from 'pg';
import { SolanaEvidenceRpc, type EvidenceRpc } from './solana-evidence.js';

export interface BackfillSignature {
  signature: string;
  slot: number;
  err: unknown;
}

export interface BackfillSource {
  source: string;
  address: string;
  process: (signature: string, slot: number) => Promise<void>;
}

export function oldestFirst(records: BackfillSignature[]): BackfillSignature[] {
  return [...records].reverse();
}

export function successfulSignature(record: BackfillSignature): boolean {
  return typeof record.signature === 'string' && record.signature.length > 0
    && Number.isSafeInteger(record.slot) && record.slot >= 0 && record.err === null;
}

type Checkpoint = {
  address: string;
  last_signature: string | null;
  target_signature: string | null;
  target_slot: number | string | null;
  before_signature: string | null;
};

type WorkerConfig = {
  intervalMs: number;
  batchSize: number;
  commitment: 'confirmed' | 'finalized';
};

export class SolanaSignatureBackfill {
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = true;
  private active: Promise<void> | null = null;
  private readonly rpc: EvidenceRpc;

  constructor(
    private readonly pool: Pool,
    private readonly sources: BackfillSource[],
    rpc: EvidenceRpc,
    private readonly config: WorkerConfig
  ) {
    this.rpc = rpc;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.runOnce();
    this.timer = setInterval(() => { void this.runOnce(); }, this.config.intervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }

  async runOnce(): Promise<void> {
    if (this.stopped) return;
    if (this.active) { await this.active; return; }
    const task = this.processSources();
    this.active = task;
    try {
      await task;
    } finally {
      if (this.active === task) this.active = null;
    }
  }

  private async processSources(): Promise<void> {
    for (const source of this.sources) {
      if (this.stopped) return;
      try {
        await this.processSource(source);
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 1000) : 'Unknown backfill error';
        await this.pool.query(
          `UPDATE solana_backfill_checkpoints
           SET status = 'error', last_error = $2, updated_at = NOW()
           WHERE source = $1`,
          [source.source, message]
        ).catch(() => undefined);
        console.error('Solana signature backfill failed:', { source: source.source, error: message });
      }
    }
  }

  private async processSource(source: BackfillSource): Promise<void> {
    let result = await this.pool.query<Checkpoint>(
      `SELECT address, last_signature, target_signature, target_slot, before_signature
       FROM solana_backfill_checkpoints WHERE source = $1`,
      [source.source]
    );
    let checkpoint = result.rows[0];

    if (!checkpoint) {
      const head = await this.fetchSignatures(source.address, { limit: 1 });
      const newest = head[0];
      await this.pool.query(
        `INSERT INTO solana_backfill_checkpoints
           (source, address, last_signature, last_slot, status, updated_at)
         VALUES ($1, $2, $3, $4, 'caught_up', NOW())
         ON CONFLICT (source) DO NOTHING`,
        [source.source, source.address, newest?.signature ?? null, newest?.slot ?? null]
      );
      // First activation establishes a baseline. It deliberately does not crawl
      // the entire lifetime of a high-volume program.
      return;
    }

    if (checkpoint.address !== source.address) {
      throw new Error(`Backfill source address changed for ${source.source}; manual checkpoint review required`);
    }

    if (!checkpoint.last_signature) {
      const head = await this.fetchSignatures(source.address, { limit: 1 });
      const newest = head[0];
      if (!newest) return;
      await this.pool.query(
        `UPDATE solana_backfill_checkpoints
         SET last_signature = $2, last_slot = $3, status = 'caught_up',
             last_error = NULL, updated_at = NOW() WHERE source = $1`,
        [source.source, newest.signature, newest.slot]
      );
      return;
    }

    if (!checkpoint.target_signature) {
      const head = await this.fetchSignatures(source.address, { limit: 1 });
      const newest = head[0];
      if (!newest || newest.signature === checkpoint.last_signature) {
        if (checkpoint.last_signature) {
          await this.pool.query(
            `UPDATE solana_backfill_checkpoints SET status = 'caught_up',
               last_error = NULL, updated_at = NOW() WHERE source = $1`,
            [source.source]
          );
        }
        return;
      }
      await this.pool.query(
        `UPDATE solana_backfill_checkpoints
         SET target_signature = $2, target_slot = $3, before_signature = NULL,
             status = 'running', last_error = NULL, updated_at = NOW()
         WHERE source = $1 AND target_signature IS NULL`,
        [source.source, newest.signature, newest.slot]
      );
      result = await this.pool.query<Checkpoint>(
        `SELECT address, last_signature, target_signature, target_slot, before_signature
         FROM solana_backfill_checkpoints WHERE source = $1`,
        [source.source]
      );
      checkpoint = result.rows[0];
    }

    if (!checkpoint?.target_signature || !checkpoint.last_signature) return;

    const page = await this.fetchSignatures(source.address, {
      limit: this.config.batchSize,
      before: checkpoint.before_signature ?? undefined,
      until: checkpoint.last_signature
    });

    if (page.length === 0) {
      await this.finishSource(source.source, checkpoint.target_signature, Number(checkpoint.target_slot));
      return;
    }

    for (const record of oldestFirst(page)) {
      if (this.stopped) return;
      if (!successfulSignature(record)) continue;
      await source.process(record.signature, record.slot);
    }

    const oldest = page[page.length - 1];
    if (page.length < this.config.batchSize) {
      await this.finishSource(source.source, checkpoint.target_signature, Number(checkpoint.target_slot));
    } else {
      await this.pool.query(
        `UPDATE solana_backfill_checkpoints
         SET before_signature = $2, status = 'running', last_error = NULL, updated_at = NOW()
         WHERE source = $1`,
        [source.source, oldest.signature]
      );
    }
  }

  private async fetchSignatures(
    address: string,
    options: { limit: number; before?: string; until?: string }
  ): Promise<BackfillSignature[]> {
    const params: Record<string, unknown> = {
      limit: options.limit,
      commitment: this.config.commitment
    };
    if (options.before) params.before = options.before;
    if (options.until) params.until = options.until;
    const response = await this.rpc.call<BackfillSignature[]>(
      'getSignaturesForAddress', [address, params]
    );
    if (!Array.isArray(response)) throw new Error('getSignaturesForAddress returned no usable page');
    return response.filter((record) => record && typeof record.signature === 'string'
      && Number.isSafeInteger(record.slot));
  }

  private async finishSource(source: string, targetSignature: string, targetSlot: number): Promise<void> {
    await this.pool.query(
      `UPDATE solana_backfill_checkpoints
       SET last_signature = $2, last_slot = $3, target_signature = NULL,
           target_slot = NULL, before_signature = NULL, status = 'caught_up',
           last_error = NULL, updated_at = NOW()
       WHERE source = $1`,
      [source, targetSignature, targetSlot]
    );
  }
}

export function createSolanaBackfillFromEnv(
  pool: Pool,
  sources: BackfillSource[]
): SolanaSignatureBackfill | null {
  if (process.env.SOLANA_BACKFILL_ENABLED !== 'true' || sources.length === 0) return null;
  const httpUrl = process.env.SOLANA_RPC_HTTP_URL;
  if (!httpUrl) throw new Error('SOLANA_RPC_HTTP_URL is required when SOLANA_BACKFILL_ENABLED=true');
  const positive = (value: string | undefined, fallback: number, maximum: number) => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
  };
  return new SolanaSignatureBackfill(pool, sources, new SolanaEvidenceRpc(httpUrl), {
    intervalMs: positive(process.env.SOLANA_BACKFILL_INTERVAL_MS, 15_000, 300_000),
    batchSize: positive(process.env.SOLANA_BACKFILL_BATCH_SIZE, 25, 100),
    commitment: process.env.SOLANA_COMMITMENT === 'finalized' ? 'finalized' : 'confirmed'
  });
}
