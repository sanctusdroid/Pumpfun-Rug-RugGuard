import Fastify from 'fastify';
import cors from '@fastify/cors';
import { pool } from './db.js';
import { authRoutes } from './auth.js';
import { launchRoutes } from './launches.js';
import { watchlistRoutes } from './watchlists.js';
import { createIndexerFromEnv } from './solana-indexer.js';
import { createProductionWorkerFromEnv } from './production-worker.js';
import { discoveryRoutes } from './discoveries.js';
import { createMintDiscoveryIndexerFromEnv, SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from './solana-mint-discovery.js';
import { PUMP_PROGRAM_ID } from './pump-event.js';
import { createSolanaBackfillFromEnv } from './solana-backfill.js';

const app = Fastify({ logger: true });
const allowedOrigins = (process.env.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
await app.register(cors, { origin: allowedOrigins.length ? allowedOrigins : false, credentials: true });
await app.register(authRoutes, { pool });
await app.register(launchRoutes, { pool });
await app.register(discoveryRoutes, { pool });
await app.register(watchlistRoutes, { pool });

app.get('/health', async (_request, reply) => {
  try {
    await pool.query('SELECT 1');
    return { status: 'ok', service: 'rugguard-api', database: 'ok' };
  } catch {
    return reply.code(503).send({ status: 'unavailable', service: 'rugguard-api', database: 'unavailable' });
  }
});

const port = Number(process.env.PORT ?? 3001);
const indexer = createIndexerFromEnv(pool);
const mintDiscoveryIndexer = createMintDiscoveryIndexerFromEnv(pool);
const workers = createProductionWorkerFromEnv(pool);
const backfill = createSolanaBackfillFromEnv(pool, [
  ...(indexer ? [{
    source: 'pump_fun',
    address: process.env.PUMP_PROGRAM_ID || PUMP_PROGRAM_ID,
    process: (signature: string, slot: number) => indexer.processBackfillSignature(signature, slot)
  }] : []),
  ...(mintDiscoveryIndexer ? [
    {
      source: 'spl_token',
      address: SPL_TOKEN_PROGRAM_ID,
      process: (signature: string, slot: number) => mintDiscoveryIndexer.processBackfillSignature(signature, slot)
    },
    {
      source: 'token_2022',
      address: TOKEN_2022_PROGRAM_ID,
      process: (signature: string, slot: number) => mintDiscoveryIndexer.processBackfillSignature(signature, slot)
    }
  ] : [])
]);
if (indexer) { indexer.start(); app.log.info('Pump.fun launch indexer enabled'); }
if (mintDiscoveryIndexer) { mintDiscoveryIndexer.start(); app.log.info('Solana-wide SPL mint discovery enabled'); }
if (workers) { workers.start(); app.log.info('Production reassessment and notification workers enabled'); }
if (backfill) { backfill.start(); app.log.info('Resumable Solana signature backfill enabled'); }

app.addHook('onClose', async () => {
  await backfill?.stop();
  await workers?.stop();
  await mintDiscoveryIndexer?.stop();
  await indexer?.stop();
  await pool.end();
});
await app.listen({ port, host: '0.0.0.0' });
