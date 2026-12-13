import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { SolanaEvidenceRpc } from './solana-evidence.js';
import { SolanaSignatureBackfill, type BackfillSignature } from './solana-backfill.js';

const { Pool } = pg;
const rpcUrl = process.env.SOLANA_RPC_HTTP_URL;
const databaseUrl = process.env.DATABASE_URL;
const address = process.env.SOLANA_BACKFILL_SMOKE_ADDRESS
  || '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const reportPath = process.env.BACKFILL_SMOKE_REPORT_PATH || 'backfill-live-validation.json';

if (!rpcUrl) throw new Error('SOLANA_RPC_HTTP_URL is required');
if (!databaseUrl) throw new Error('DATABASE_URL is required');

const databaseHost = new URL(databaseUrl).hostname;
if (!['localhost', '127.0.0.1', '::1', 'postgres'].includes(databaseHost)) {
  throw new Error('Refusing to run: live backfill smoke test requires an isolated local PostgreSQL database');
}

const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5_000 });
const rpc = new SolanaEvidenceRpc(rpcUrl);
const commitment: 'confirmed' | 'finalized' = process.env.SOLANA_COMMITMENT === 'finalized' ? 'finalized' : 'confirmed';

async function checkpoint() {
  const result = await pool.query<{
    last_signature: string | null;
    target_signature: string | null;
    before_signature: string | null;
    status: string;
  }>(
    `SELECT last_signature, target_signature, before_signature, status
     FROM solana_backfill_checkpoints WHERE source = 'live_smoke'`
  );
  return result.rows[0];
}

async function processedCount(): Promise<number> {
  const result = await pool.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM backfill_smoke_processed"
  );
  return Number(result.rows[0]?.count ?? 0);
}

try {
  await pool.query(`
    CREATE TABLE solana_backfill_checkpoints (
      source TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      last_signature TEXT,
      last_slot BIGINT,
      target_signature TEXT,
      target_slot BIGINT,
      before_signature TEXT,
      status TEXT NOT NULL DEFAULT 'uninitialized'
        CHECK (status IN ('uninitialized', 'caught_up', 'running', 'error')),
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((target_signature IS NULL) = (target_slot IS NULL))
    );
    CREATE TABLE backfill_smoke_processed (
      signature TEXT PRIMARY KEY,
      slot BIGINT NOT NULL,
      transaction_available BOOLEAN NOT NULL,
      processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const signatures = await rpc.call<BackfillSignature[]>('getSignaturesForAddress', [
    address, { limit: 20, commitment }
  ]);
  if (!Array.isArray(signatures) || signatures.length < 5) {
    throw new Error('RPC returned fewer than five recent signatures; cannot create a meaningful restart test');
  }

  // Public RPCs can return signatures whose transaction bodies are no longer
  // available. Build a recent contiguous window whose successful transactions
  // can actually be fetched before choosing the checkpoint boundary.
  const replayWindow: BackfillSignature[] = [];
  let retrievableTransactions = 0;
  for (const signature of signatures) {
    if (!signature || typeof signature.signature !== 'string' || !Number.isSafeInteger(signature.slot)) break;
    replayWindow.push(signature);
    if (signature.err !== null) continue;
    const transaction = await rpc.call<unknown>('getTransaction', [
      signature.signature,
      { encoding: 'json', commitment, maxSupportedTransactionVersion: 0 }
    ]);
    if (!transaction) {
      replayWindow.pop();
      break;
    }
    retrievableTransactions += 1;
    if (retrievableTransactions >= 3) break;
  }
  if (retrievableTransactions < 3 || replayWindow.length < 3) {
    throw new Error(
      'RPC could not provide three retrievable recent transactions in sequence; configure a provider with reliable historical transaction access'
    );
  }
  const anchor = replayWindow[replayWindow.length - 1];
  if (!anchor || typeof anchor.signature !== 'string' || !Number.isSafeInteger(anchor.slot)) {
    throw new Error('RPC returned an invalid checkpoint anchor');
  }

  const targetHead = signatures[0];
  if (!targetHead || typeof targetHead.signature !== 'string' || !Number.isSafeInteger(targetHead.slot)) {
    throw new Error('RPC returned an invalid current-head signature');
  }
  await pool.query(
    `INSERT INTO solana_backfill_checkpoints
       (source, address, last_signature, last_slot, target_signature, target_slot, status)
     VALUES ('live_smoke', $1, $2, $3, $4, $5, 'running')`,
    [address, anchor.signature, anchor.slot, targetHead.signature, targetHead.slot]
  );

  const source = {
    source: 'live_smoke',
    address,
    process: async (signature: string, slot: number) => {
      const transaction = await rpc.call<unknown>('getTransaction', [
        signature,
        { encoding: 'json', commitment, maxSupportedTransactionVersion: 0 }
      ]);
      if (!transaction) throw new Error(`RPC could not retrieve transaction ${signature}`);
      await pool.query(
        `INSERT INTO backfill_smoke_processed (signature, slot, transaction_available)
         VALUES ($1, $2, TRUE) ON CONFLICT (signature) DO NOTHING`,
        [signature, slot]
      );
    }
  };
  const config = { intervalMs: 60_000, batchSize: 1, commitment };
  const firstWorker = new SolanaSignatureBackfill(pool, [source], rpc, config);

  firstWorker.start();
  await firstWorker.runOnce();
  await firstWorker.stop();

  const afterFirstPage = await checkpoint();
  if (!afterFirstPage || afterFirstPage.status !== 'running' || !afterFirstPage.before_signature) {
    throw new Error(`Expected a persisted in-progress checkpoint after first page; got ${JSON.stringify(afterFirstPage)}`);
  }
  const firstPageProcessed = await processedCount();

  // A distinct worker instance proves that continuation comes from PostgreSQL,
  // not the first worker's in-memory state.
  const restartedWorker = new SolanaSignatureBackfill(pool, [source], rpc, config);
  restartedWorker.start();
  await restartedWorker.runOnce();

  let current = await checkpoint();
  for (let attempt = 0; attempt < 30 && current?.status === 'running'; attempt += 1) {
    await restartedWorker.runOnce();
    current = await checkpoint();
  }
  await restartedWorker.stop();

  if (!current || current.status !== 'caught_up' || current.target_signature !== null
    || current.before_signature !== null) {
    throw new Error(`Backfill did not reach caught_up after restart: ${JSON.stringify(current)}`);
  }
  const totalProcessed = await processedCount();
  if (totalProcessed <= firstPageProcessed) {
    throw new Error('Restarted worker did not recover any additional transaction signatures');
  }

  const report = {
    result: 'passed',
    network: 'Solana mainnet RPC',
    address,
    commitment,
    initialSignaturesObserved: signatures.length,
    replayWindowSignatures: replayWindow.length,
    preflightTransactionsAvailable: retrievableTransactions,
    checkpointAnchorSlot: anchor.slot,
    processedBeforeRestart: firstPageProcessed,
    processedAfterRestart: totalProcessed,
    recoveredAfterRestart: totalProcessed - firstPageProcessed,
    finalCheckpointStatus: current.status,
    restartVerifiedWithNewWorkerInstance: true,
    database: 'isolated local PostgreSQL'
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} finally {
  await pool.end();
}
