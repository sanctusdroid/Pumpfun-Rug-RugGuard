import Fastify from 'fastify';
import cors from '@fastify/cors';
import { z } from 'zod';
import { pool } from './db.js';
import { authRoutes } from './auth.js';

const app = Fastify({ logger: true });
const allowedOrigins = (process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

await app.register(cors, {
  origin: allowedOrigins.length ? allowedOrigins : false,
  credentials: true
});
await app.register(authRoutes, { pool });

const launchSchema = z.object({
  mint: z.string().min(32),
  name: z.string(),
  symbol: z.string(),
  launchedAt: z.string().datetime(),
  risk: z.object({
    level: z.enum(['unknown', 'low', 'medium', 'high']),
    score: z.number().min(0).max(100),
    confidence: z.enum(['low', 'medium', 'high']),
    reasons: z.array(z.string())
  })
});

const launches = [
  {
    mint: 'Demo111111111111111111111111111111111111111',
    name: 'RugGuard Demo',
    symbol: 'DEMO',
    launchedAt: new Date().toISOString(),
    risk: {
      level: 'unknown' as const,
      score: 50,
      confidence: 'low' as const,
      reasons: ['Insufficient launch data']
    }
  }
];

app.get('/health', async () => ({ status: 'ok', service: 'rugguard-api' }));

// Public endpoints: scanning does not require an account or subscription.
app.get('/v1/launches', async () => {
  return { data: launches.map((item) => launchSchema.parse(item)) };
});

app.get('/v1/tokens/:mint', async (request, reply) => {
  const params = z.object({ mint: z.string().min(32) }).parse(request.params);
  const token = launches.find((item) => item.mint === params.mint);
  if (!token) return reply.code(404).send({ error: 'Token not found' });
  return { data: launchSchema.parse(token) };
});

const port = Number(process.env.PORT ?? 3001);
await app.listen({ port, host: '0.0.0.0' });
