import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0)
});

export async function discoveryRoutes(app: FastifyInstance, options: { pool: Pool }) {
  app.get('/v1/discoveries', async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid pagination parameters' });
    const { limit, offset } = parsed.data;
    const result = await options.pool.query(
      `SELECT mint, token_program_id, mint_authority, freeze_authority, decimals,
        transaction_signer, signature, slot, block_time, launch_source, instruction_program_ids,
        supply_status, tradability_status, pool_status, liquidity_venue, pool_address, quote_mint,\n        base_reserve, quote_reserve, pool_checked_at, discovered_at
       FROM token_discoveries
       ORDER BY slot DESC, discovered_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const count = await options.pool.query('SELECT COUNT(*)::int AS count FROM token_discoveries');
    return {
      data: result.rows.map((row) => ({
        mint: row.mint,
        tokenProgram: row.token_program_id,
        mintAuthority: row.mint_authority,
        freezeAuthority: row.freeze_authority,
        decimals: Number(row.decimals),
        transactionSigner: row.transaction_signer,
        signature: row.signature,
        slot: Number(row.slot),
        launchedAt: row.block_time ? new Date(String(row.block_time)).toISOString() : null,
        source: row.launch_source,
        instructionProgramIds: row.instruction_program_ids,
        supplyStatus: row.supply_status,
        tradabilityStatus: row.tradability_status,
        discoveredAt: new Date(String(row.discovered_at)).toISOString()
      })),
      pagination: { limit, offset, count: Number(count.rows[0]?.count ?? 0) }
    };
  });
}
