import Fastify from 'fastify';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { launchRoutes } from './launches.js';
import { SolanaEvidenceRpc } from './solana-evidence.js';
import { PumpLaunchIndexer } from './solana-indexer.js';
import { PUMP_PROGRAM_ID } from './pump-event.js';

const databaseUrl = process.env.DATABASE_URL;
const httpUrl = process.env.SOLANA_RPC_HTTP_URL;
if (!databaseUrl || !httpUrl) throw new Error('DATABASE_URL and SOLANA_RPC_HTTP_URL are required');

const databaseHost = new URL(databaseUrl).hostname;
if (!['localhost', '127.0.0.1', '::1', 'postgres'].includes(databaseHost)) {
  throw new Error('Live ingestion smoke test refuses to use a non-local database');
}

const pool = new Pool({ connectionString: databaseUrl });
const reportPath = resolve(
  process.env.GITHUB_WORKSPACE ?? process.cwd(),
  process.env.LIVE_INGESTION_REPORT_PATH ?? 'live-solana-ingestion.json'
);
const rpc = new SolanaEvidenceRpc(httpUrl);
const report: Record<string, unknown> = {
  network: 'solana-mainnet',
  source: 'pump_fun',
  programId: PUMP_PROGRAM_ID,
  databaseIsolation: 'local ephemeral PostgreSQL',
  transactionCandidatesChecked: 0,
  ingestion: 'not_started',
  apiReadback: 'not_started'
};

try {
  const migrationDirectory = resolve(process.cwd(), 'migrations');
  const migrations = (await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort();
  for (const migration of migrations) {
    await pool.query(await readFile(resolve(migrationDirectory, migration), 'utf8'));
  }

  const signatures = await rpc.call<Array<{ signature: string; slot: number; err: unknown }>>(
    'getSignaturesForAddress',
    [PUMP_PROGRAM_ID, { limit: 100, commitment: 'confirmed' }]
  );
  if (!Array.isArray(signatures) || signatures.length === 0) {
    throw new Error('RPC returned no recent Pump.fun program signatures');
  }

  const indexer = new PumpLaunchIndexer(pool, {
    httpUrl,
    wsUrl: 'wss://unused.invalid/',
    programId: PUMP_PROGRAM_ID,
    commitment: 'confirmed'
  });
  let selected: { signature: string; slot: number; mint: string } | null = null;

  for (const record of signatures) {
    if (record.err !== null || !record.signature || !Number.isSafeInteger(record.slot)) continue;
    const transaction = await rpc.call<{
      blockTime: number | null;
      meta?: { err?: unknown; logMessages?: string[] | null } | null;
    }>('getTransaction', [
      record.signature,
      { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }
    ]);
    report.transactionCandidatesChecked = Number(report.transactionCandidatesChecked) + 1;
    if (!transaction?.meta || transaction.meta.err !== null) continue;
    const logs = transaction.meta.logMessages ?? [];
    if (!logs.some((line) => /Instruction: Create(?:V2)?\b/.test(line))) continue;

    await indexer.processBackfillSignature(record.signature, record.slot);
    const stored = await pool.query<{ mint: string }>(
      'SELECT mint FROM launches WHERE signature = $1 ORDER BY indexed_at DESC LIMIT 1',
      [record.signature]
    );
    if (stored.rows[0]?.mint) {
      selected = { signature: record.signature, slot: record.slot, mint: stored.rows[0].mint };
      break;
    }
  }

  if (!selected) {
    throw new Error('No recent Pump.fun Create/CreateV2 transaction could be ingested from the sampled 100 signatures');
  }

  report.transactionCandidatesChecked = Number(report.transactionCandidatesChecked);
  report.ingestion = 'passed';
  report.signature = selected.signature;
  report.slot = selected.slot;
  report.mint = selected.mint;

  const app = Fastify();
  await app.register(launchRoutes, { pool });
  await app.ready();
  const response = await app.inject({ method: 'GET', url: `/v1/tokens/${selected.mint}` });
  if (response.statusCode !== 200 || response.json<{ data?: { mint?: string } }>().data?.mint !== selected.mint) {
    throw new Error(`API readback failed with HTTP ${response.statusCode}`);
  }
  report.apiReadback = 'passed';
  report.apiStatus = response.statusCode;
  await app.close();
  await writeFile(reportPath, JSON.stringify(report, null, 2));
  process.stdout.write(`${JSON.stringify(report)}\n`);
} catch (error) {
  report.error = error instanceof Error ? error.message : 'Unknown live ingestion validation error';
  await writeFile(reportPath, JSON.stringify(report, null, 2)).catch(() => undefined);
  throw error;
} finally {
  await pool.end();
}
