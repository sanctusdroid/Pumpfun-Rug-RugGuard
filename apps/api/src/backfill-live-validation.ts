// Live validation uses isolated Postgres and authenticated provider RPC when configured.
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

  // Probe the endpoint directly before using the shared RPC wrapper. This
  // distinguishes provider/auth/HTTP failures from response parsing issues.
  const endpointHost = new URL(rpcUrl).hostname;
  const diagnosticResponse = await fetch(rpcUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(process.env.SOLANA_RPC_AUTH_TOKEN ? { 'x-token': process.env.SOLANA_RPC_AUTH_TOKEN } : {})
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'backfill-smoke-diagnostic',
      method: 'getSignaturesForAddress',
      params: [address, { limit: 20, commitment }]
    }),
    signal: AbortSignal.timeout(10_000)
  });
  const diagnosticText = await diagnosticResponse.text();
  let diagnosticPayload: {
    result?: unknown;
    error?: { code?: number; message?: string };
  };
  try {
    diagnosticPayload = JSON.parse(diagnosticText) as typeof diagnosticPayload;
  } catch {
    throw new Error(
      `RPC diagnostic failed: host=${endpointHost}, HTTP ${diagnosticResponse.status}, content-type=${diagnosticResponse.headers.get('content-type') ?? 'unknown'}, response was not JSON`
    );
  }
  const diagnosticResultCount = Array.isArray(diagnosticPayload.result)
    ? diagnosticPayload.result.length : null;
  const diagnostic = {
    host: endpointHost,
    httpStatus: diagnosticResponse.status,
    jsonRpcErrorCode: diagnosticPayload.error?.code ?? null,
    jsonRpcErrorMessage: diagnosticPayload.error?.message ?? null,
    resultType: Array.isArray(diagnosticPayload.result) ? 'array' : typeof diagnosticPayload.result,
    resultCount: diagnosticResultCount
  };
  process.stdout.write(`RPC endpoint diagnostic: ${JSON.stringify(diagnostic)}\\n`);
  if (!diagnosticResponse.ok || diagnosticPayload.error || !Array.isArray(diagnosticPayload.result)) {
    throw new Error(
      `RPC endpoint diagnostic failed: host=${endpointHost}, HTTP ${diagnosticResponse.status}, JSON-RPC error ${diagnosticPayload.error?.code ?? 'none'}: ${diagnosticPayload.error?.message ?? 'none'}`
    );
  }

  // A program's own address is not guaranteed to have a useful signature
  // history on every provider. Probe the same source families used by the
  // production backfill worker and choose one with a real, retrievable window.
  const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const token2022Program = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
  const systemProgram = '11111111111111111111111111111111';
  const defaultPumpProgram = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
  const addressesToProbe = address === defaultPumpProgram
    ? [address, tokenProgram, token2022Program, systemProgram]
    : [address];
  const probeResults: Array<{ address: string; signatureCount: number; retrievable: number }> = [];
  let selectedAddress: string | null = null;
  let signatures: BackfillSignature[] = [];
  let replayWindow: BackfillSignature[] = [];
  let retrievableTransactions = 0;

  for (const candidateAddress of addressesToProbe) {
    const candidateSignatures = await rpc.call<BackfillSignature[]>('getSignaturesForAddress', [
      candidateAddress, { limit: 20, commitment }
    ]);
    const validSignatures = Array.isArray(candidateSignatures) ? candidateSignatures : [];
    const candidateWindow: BackfillSignature[] = [];
    let candidateRetrievable = 0;

    // Build a recent contiguous window. Failed signatures are retained as
    // cursor history but do not require transaction bodies.
    for (const signature of validSignatures) {
      if (!signature || typeof signature.signature !== 'string' || !Number.isSafeInteger(signature.slot)) break;
      candidateWindow.push(signature);
      if (signature.err !== null) continue;
      const transaction = await rpc.call<unknown>('getTransaction', [
        signature.signature,
        { encoding: 'json', commitment, maxSupportedTransactionVersion: 0 }
      ]);
      if (!transaction) {
        candidateWindow.pop();
        break;
      }
      candidateRetrievable += 1;
      if (candidateRetrievable >= 3) break;
    }

    probeResults.push({
      address: candidateAddress,
      signatureCount: validSignatures.length,
      retrievable: candidateRetrievable
    });
    if (candidateRetrievable >= 3 && candidateWindow.length >= 3) {
      selectedAddress = candidateAddress;
      signatures = validSignatures;
      replayWindow = candidateWindow;
      retrievableTransactions = candidateRetrievable;
      break;
    }
  }

  if (!selectedAddress) {
    const diagnostics = probeResults.map((item) =>
      `${item.address}: ${item.signatureCount} signatures, ${item.retrievable} retrievable transactions`
    ).join('; ');
    throw new Error(
      `No candidate RPC address provided three retrievable recent transactions. Probe results: ${diagnostics || 'no valid RPC signature arrays'}`
    );
  }
  const effectiveAddress = selectedAddress;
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
    [effectiveAddress, anchor.signature, anchor.slot, targetHead.signature, targetHead.slot]
  );

  const source = {
    source: 'live_smoke',
    address: effectiveAddress,
    process: async (signature: string, slot: number) => {
      let transaction: unknown = null;
      // Providers can transiently return null even after a successful preflight
      // read. Retry the same signature without advancing the durable cursor.
      for (let attempt = 0; attempt < 4 && !transaction; attempt += 1) {
        transaction = await rpc.call<unknown>('getTransaction', [
          signature,
          { encoding: 'json', commitment, maxSupportedTransactionVersion: 0 }
        ]);
        if (!transaction && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
      }
      if (!transaction) throw new Error(`RPC could not retrieve transaction ${signature} after 4 attempts`);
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
    address: effectiveAddress,
    requestedAddress: address,
    probedAddresses: probeResults,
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
