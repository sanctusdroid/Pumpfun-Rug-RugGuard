import Fastify from 'fastify';
import cors from '@fastify/cors';
import { pool } from './db.js';
import { authRoutes } from './auth.js';
import { launchRoutes } from './launches.js';
import { watchlistRoutes } from './watchlists.js';
import { createIndexerFromEnv } from './solana-indexer.js';
const app = Fastify({ logger: true });
const allowedOrigins = (process.env.CORS_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean);
await app.register(cors, { origin: allowedOrigins.length ? allowedOrigins : false, credentials: true });
await app.register(authRoutes, { pool });
await app.register(launchRoutes, { pool });
await app.register(watchlistRoutes, { pool });
app.get('/health', async () => ({ status: 'ok', service: 'rugguard-api' }));
const port = Number(process.env.PORT ?? 3001);
const indexer = createIndexerFromEnv(pool);
if (indexer) { indexer.start(); app.log.info('Pump.fun launch indexer enabled'); }
app.addHook('onClose', async () => { await indexer?.stop(); await pool.end(); });
await app.listen({ port, host: '0.0.0.0' });
