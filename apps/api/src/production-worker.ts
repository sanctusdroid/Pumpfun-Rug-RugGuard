import type { Pool } from 'pg';
import { assessAndPersistLaunch, SolanaEvidenceRpc } from './solana-evidence.js';
import { deliverPendingNotifications } from './notification-service.js';

type WorkerConfig = {
  httpUrl: string;
  programId: string;
  reassessIntervalMs?: number;
  notificationIntervalMs?: number;
  staleAfterMs?: number;
  batchSize?: number;
};

export class ProductionWorker {
  private readonly rpc: SolanaEvidenceRpc;
  private reassessTimer: ReturnType<typeof setInterval> | null = null;
  private notificationTimer: ReturnType<typeof setInterval> | null = null;
  private runningReassessment = false;
  private runningNotifications = false;
  private stopped = true;
  private readonly activeTasks = new Set<Promise<void>>();

  constructor(private readonly pool: Pool, private readonly config: WorkerConfig) {
    this.rpc = new SolanaEvidenceRpc(config.httpUrl);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.scheduleReassessment();
    this.scheduleNotificationRetry();
    this.reassessTimer = setInterval(() => this.scheduleReassessment(), this.config.reassessIntervalMs ?? 5 * 60_000);
    this.notificationTimer = setInterval(() => this.scheduleNotificationRetry(), this.config.notificationIntervalMs ?? 30_000);
    this.reassessTimer.unref?.();
    this.notificationTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reassessTimer) clearInterval(this.reassessTimer);
    if (this.notificationTimer) clearInterval(this.notificationTimer);
    this.reassessTimer = null;
    this.notificationTimer = null;
    // Drain in-flight work before the API closes the shared database pool.
    await Promise.all([...this.activeTasks]);
  }

  private track(task: Promise<void>): void {
    this.activeTasks.add(task);
    void task.finally(() => this.activeTasks.delete(task));
  }

  private scheduleReassessment(): void {
    this.track(this.reassessBatch());
  }

  private scheduleNotificationRetry(): void {
    this.track(this.retryNotifications());
  }

  private async reassessBatch(): Promise<void> {
    if (this.stopped || this.runningReassessment) return;
    this.runningReassessment = true;
    try {
      const staleAfter = this.config.staleAfterMs ?? 15 * 60_000;
      const batchSize = this.config.batchSize ?? 25;
      const result = await this.pool.query<{
        mint: string; bonding_curve: string; creator: string;
      }>(
        `SELECT l.mint, l.bonding_curve, l.creator
         FROM launches l
         LEFT JOIN LATERAL (
           SELECT assessed_at FROM risk_assessments
           WHERE mint = l.mint ORDER BY assessed_at DESC LIMIT 1
         ) latest ON TRUE
         WHERE latest.assessed_at IS NULL OR latest.assessed_at < NOW() - ($1 * INTERVAL '1 millisecond')
         ORDER BY COALESCE(latest.assessed_at, l.indexed_at) ASC
         LIMIT $2`,
        [staleAfter, batchSize]);
      for (const launch of result.rows) {
        if (this.stopped) break;
        try {
          await assessAndPersistLaunch(this.pool, this.rpc, {
            mint: launch.mint, bondingCurve: launch.bonding_curve,
            creator: launch.creator, programId: this.config.programId
          });
        } catch (error) {
          console.error('Periodic risk reassessment failed:', {
            mint: launch.mint, error: error instanceof Error ? error.message : 'unknown'
          });
        }
      }
    } catch (error) {
      console.error('Periodic reassessment batch failed:', error);
    } finally {
      this.runningReassessment = false;
    }
  }

  private async retryNotifications(): Promise<void> {
    if (this.stopped || this.runningNotifications) return;
    this.runningNotifications = true;
    try {
      const users = await this.pool.query<{ user_id: string }>(
        `SELECT DISTINCT user_id FROM notification_events
         WHERE delivery_status = 'queued'
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
         ORDER BY user_id LIMIT 100`);
      for (const row of users.rows) {
        if (this.stopped) break;
        await deliverPendingNotifications(this.pool, row.user_id);
      }
      // Events which exhausted the retry budget are terminal, not silently lost.
      await this.pool.query(
        `UPDATE notification_events SET delivery_status = 'failed',
           last_error = COALESCE(last_error, 'Retry limit reached'), next_attempt_at = NULL
         WHERE delivery_status = 'queued' AND attempt_count >= 8
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())`);
    } catch (error) {
      console.error('Notification retry batch failed:', error);
    } finally {
      this.runningNotifications = false;
    }
  }
}

export function createProductionWorkerFromEnv(pool: Pool): ProductionWorker | null {
  if (process.env.PRODUCTION_WORKERS_ENABLED !== 'true') return null;
  const httpUrl = process.env.SOLANA_RPC_HTTP_URL;
  if (!httpUrl) throw new Error('SOLANA_RPC_HTTP_URL is required when PRODUCTION_WORKERS_ENABLED=true');
  const programId = process.env.PUMP_PROGRAM_ID || '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
  const number = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return new ProductionWorker(pool, {
    httpUrl, programId,
    reassessIntervalMs: number(process.env.REASSESS_INTERVAL_MS, 5 * 60_000),
    notificationIntervalMs: number(process.env.NOTIFICATION_RETRY_INTERVAL_MS, 30_000),
    staleAfterMs: number(process.env.RISK_STALE_AFTER_MS, 15 * 60_000),
    batchSize: Math.min(100, number(process.env.REASSESS_BATCH_SIZE, 25))
  });
}
