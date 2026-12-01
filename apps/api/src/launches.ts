import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0)
});
const mintSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

function serializeLaunch(row: Record<string, unknown>) {
  return {
    mint: row.mint,
    name: row.name,
    symbol: row.symbol,
    uri: row.uri,
    bondingCurve: row.bonding_curve,
    creator: row.creator,
    signature: row.signature,
    slot: Number(row.slot),
    launchedAt: row.block_time
      ? new Date(String(row.block_time)).toISOString()
      : new Date(Number(row.event_timestamp) * 1000).toISOString(),
    risk: {
      level: 'unknown' as const,
      score: null,
      confidence: 'low' as const,
      reasons: ['Risk analysis has not been run for this launch']
    },
    evidence: {
      source: 'solana',
      commitment: row.source_commitment,
      virtualTokenReserves: String(row.virtual_token_reserves),
      virtualSolReserves: String(row.virtual_sol_reserves),
      realTokenReserves: String(row.real_token_reserves),
      tokenTotalSupply: String(row.token_total_supply)
    }
  };
}

export async function launchRoutes(app: FastifyInstance, options: { pool: Pool }) {
  app.get('/v1/launches', async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid pagination parameters' });
    const { limit, offset } = parsed.data;
    const result = await options.pool.query(
      `SELECT mint, name, symbol, uri, bonding_curve, creator, signature, slot, block_time,
              event_timestamp, source_commitment, virtual_token_reserves, virtual_sol_reserves,
              real_token_reserves, token_total_supply
       FROM launches ORDER BY slot DESC, indexed_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return { data: result.rows.map(serializeLaunch), pagination: { limit, offset, count: result.rowCount ?? 0 } };
  });

  app.get('/v1/tokens/:mint', async (request, reply) => {
    const params = z.object({ mint: mintSchema }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid mint address' });
    const result = await options.pool.query(
      `SELECT mint, name, symbol, uri, bonding_curve, creator, signature, slot, block_time,
              event_timestamp, source_commitment, virtual_token_reserves, virtual_sol_reserves,
              real_token_reserves, token_total_supply
       FROM launches WHERE mint = $1`,
      [params.data.mint]
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Token not found' });
    return { data: serializeLaunch(result.rows[0]) };
  });
}
