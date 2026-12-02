import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0)
});
const mintSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

function serializeLaunch(row: Record<string, unknown>) {
  const riskFeatures = row.risk_features && typeof row.risk_features === 'object'
    ? row.risk_features as Record<string, unknown> : {};
  const score = row.risk_score === null || row.risk_score === undefined ? null : Number(row.risk_score);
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
      level: score === null ? 'unknown' : score >= 85 ? 'low' : score >= 70 ? 'medium' : 'high',
      score,
      scoreType: 'quality' as const,
      confidence: row.risk_confidence ?? 'low',
      coveragePct: row.risk_coverage_pct === null || row.risk_coverage_pct === undefined
        ? 0 : Number(row.risk_coverage_pct),
      scoringVersion: row.scoring_version ?? null,
      eligible: row.risk_eligible === true,
      reasons: Array.isArray(row.risk_reasons) ? row.risk_reasons : [],
      blockers: Array.isArray(row.risk_blockers) ? row.risk_blockers : []
    },
    evidence: {
      source: 'solana',
      commitment: row.source_commitment,
      virtualTokenReserves: String(row.virtual_token_reserves),
      virtualSolReserves: String(row.virtual_sol_reserves),
      realTokenReserves: String(row.real_token_reserves),
      tokenTotalSupply: String(row.token_total_supply),
      creatorHistory: {
        priorLaunchesObserved: typeof riskFeatures.creatorPriorLaunches === 'number'
          ? riskFeatures.creatorPriorLaunches : null,
        firstSeenAt: typeof riskFeatures.creatorFirstSeenAt === 'string'
          ? riskFeatures.creatorFirstSeenAt : null,
        source: riskFeatures.creatorHistorySource ?? null,
        verdict: 'unknown'
      },
      tradingDistribution: {
        healthy: typeof riskFeatures.tradingDistributionHealthy === 'boolean'
          ? riskFeatures.tradingDistributionHealthy : null,
        sampleSize: typeof riskFeatures.tradingSampleSize === 'number'
          ? riskFeatures.tradingSampleSize : null,
        uniqueTraders: typeof riskFeatures.tradingUniqueTraders === 'number'
          ? riskFeatures.tradingUniqueTraders : null,
        topWalletSharePct: typeof riskFeatures.tradingTopWalletSharePct === 'number'
          ? riskFeatures.tradingTopWalletSharePct : null,
        sampleWindow: 'up to 30 recent Pump bonding-curve transactions'
      }
    }
  };
}

const launchSelect = `SELECT l.mint, l.name, l.symbol, l.uri, l.bonding_curve, l.creator,
  l.signature, l.slot, l.block_time, l.event_timestamp, l.source_commitment,
  l.virtual_token_reserves, l.virtual_sol_reserves, l.real_token_reserves, l.token_total_supply,
  ra.score AS risk_score, ra.confidence AS risk_confidence, ra.coverage_pct AS risk_coverage_pct,
  ra.scoring_version, ra.eligible AS risk_eligible, ra.reasons AS risk_reasons,
  ra.blockers AS risk_blockers, ra.features AS risk_features
  FROM launches l
  LEFT JOIN LATERAL (
    SELECT score, confidence, coverage_pct, scoring_version, eligible, reasons, blockers, features
    FROM risk_assessments WHERE mint = l.mint
    ORDER BY assessed_at DESC LIMIT 1
  ) ra ON TRUE`;

export async function launchRoutes(app: FastifyInstance, options: { pool: Pool }) {
  app.get('/v1/launches', async (request, reply) => {
    const parsed = querySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid pagination parameters' });
    const { limit, offset } = parsed.data;
    const result = await options.pool.query(
      `${launchSelect}
       WHERE ra.eligible = TRUE AND ra.score BETWEEN 70 AND 99
       ORDER BY ra.score DESC, l.slot DESC, l.indexed_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const count = await options.pool.query(
      `SELECT COUNT(*)::int AS count FROM launches l
       JOIN LATERAL (
         SELECT score, eligible FROM risk_assessments WHERE mint = l.mint
         ORDER BY assessed_at DESC LIMIT 1
       ) ra ON TRUE
       WHERE ra.eligible = TRUE AND ra.score BETWEEN 70 AND 99`
    );
    return {
      data: result.rows.map(serializeLaunch),
      pagination: { limit, offset, count: Number(count.rows[0]?.count ?? 0) }
    };
  });

  app.get('/v1/tokens/:mint', async (request, reply) => {
    const params = z.object({ mint: mintSchema }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: 'Invalid mint address' });
    const result = await options.pool.query(
      `${launchSelect} WHERE l.mint = $1`,
      [params.data.mint]
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Token not found' });
    return { data: serializeLaunch(result.rows[0]) };
  });
}
