import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from './auth.js';
import { deliverPendingNotifications } from './notification-service.js';
const mintSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const pushTokenSchema = z.string().regex(/^(ExpoPushToken|ExponentPushToken)\[[A-Za-z0-9_-]+\]$/);
const preferenceSchema = z.object({
  enabled: z.boolean().optional(), scoreChanges: z.boolean().optional(),
  eligibilityLost: z.boolean().optional(), criticalRisks: z.boolean().optional()
}).refine((value) => Object.keys(value).length > 0);

export const watchlistRoutes: FastifyPluginAsync<{ pool: Pool }> = async (app, { pool }) => {
  app.addHook('preHandler', async (request) => requireAuth(pool, request));
  app.get('/v1/watchlist', async (request) => {
    const result = await pool.query(
      \`SELECT l.mint, l.name, l.symbol, l.bonding_curve, w.created_at,
              ra.score, ra.eligible, ra.confidence, ra.coverage_pct, ra.blockers
       FROM user_watchlist w JOIN launches l ON l.mint = w.mint
       LEFT JOIN LATERAL (
         SELECT score, eligible, confidence, coverage_pct, blockers
         FROM risk_assessments WHERE mint = l.mint ORDER BY assessed_at DESC LIMIT 1
       ) ra ON TRUE
       WHERE w.user_id = $1 ORDER BY w.created_at DESC\`, [request.authUser!.id]);
    return { data: result.rows };
  });
  app.post('/v1/watchlist', async (request, reply) => {
    const parsed = z.object({ mint: mintSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid mint address.' });
    const result = await pool.query(
      \`INSERT INTO user_watchlist (user_id, mint)
       SELECT $1, mint FROM launches WHERE mint = $2
       ON CONFLICT (user_id, mint) DO NOTHING RETURNING mint\`,
      [request.authUser!.id, parsed.data.mint]);
    if (!result.rowCount) {
      const exists = await pool.query('SELECT 1 FROM launches WHERE mint = $1', [parsed.data.mint]);
      if (!exists.rowCount) return reply.code(404).send({ error: 'Token not found.' });
    }
    return reply.code(result.rowCount ? 201 : 200).send({ mint: parsed.data.mint, saved: true });
  });
  app.delete('/v1/watchlist/:mint', async (request, reply) => {
    const parsed = z.object({ mint: mintSchema }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid mint address.' });
    await pool.query('DELETE FROM user_watchlist WHERE user_id = $1 AND mint = $2', [request.authUser!.id, parsed.data.mint]);
    return reply.code(204).send();
  });
  app.get('/v1/notifications', async (request, reply) => {
    const parsed = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid limit.' });
    const result = await pool.query(
      \`SELECT id, mint, event_type AS "eventType", title, body,
              delivery_status AS "deliveryStatus", created_at AS "createdAt", read_at AS "readAt"
       FROM notification_events WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2\`,
      [request.authUser!.id, parsed.data.limit]);
    return { data: result.rows };
  });
  app.post('/v1/notifications/read', async (request, reply) => {
    const parsed = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid notification IDs.' });
    await pool.query('UPDATE notification_events SET read_at = COALESCE(read_at, NOW()) WHERE user_id = $1 AND id = ANY($2::uuid[])',
      [request.authUser!.id, parsed.data.ids]);
    return { success: true };
  });
  app.get('/v1/notification-preferences', async (request) => {
    const result = await pool.query(
      \`INSERT INTO notification_preferences (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING enabled, score_changes AS "scoreChanges", eligibility_lost AS "eligibilityLost",
         critical_risks AS "criticalRisks"\`, [request.authUser!.id]);
    if (result.rowCount) return { data: result.rows[0] };
    const existing = await pool.query(
      'SELECT enabled, score_changes AS "scoreChanges", eligibility_lost AS "eligibilityLost", critical_risks AS "criticalRisks" FROM notification_preferences WHERE user_id = $1',
      [request.authUser!.id]);
    return { data: existing.rows[0] };
  });
  app.patch('/v1/notification-preferences', async (request, reply) => {
    const parsed = preferenceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid notification preferences.' });
    const value = parsed.data;
    await pool.query(
      \`INSERT INTO notification_preferences (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING\`,
      [request.authUser!.id]);
    const result = await pool.query(
      \`UPDATE notification_preferences SET
         enabled = COALESCE($2, enabled), score_changes = COALESCE($3, score_changes),
         eligibility_lost = COALESCE($4, eligibility_lost), critical_risks = COALESCE($5, critical_risks),
         updated_at = NOW() WHERE user_id = $1
       RETURNING enabled, score_changes AS "scoreChanges",
         eligibility_lost AS "eligibilityLost", critical_risks AS "criticalRisks"\`,
      [request.authUser!.id, value.enabled ?? null, value.scoreChanges ?? null,
        value.eligibilityLost ?? null, value.criticalRisks ?? null]);
    return { data: result.rows[0] };
  });
  app.post('/v1/push-devices', async (request, reply) => {
    const parsed = z.object({ expoPushToken: pushTokenSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Expo push token.' });
    await pool.query(
      \`INSERT INTO push_devices (user_id, expo_push_token) VALUES ($1, $2)
       ON CONFLICT (expo_push_token) DO UPDATE SET user_id = EXCLUDED.user_id, last_seen_at = NOW()\`,
      [request.authUser!.id, parsed.data.expoPushToken]);
    await deliverPendingNotifications(pool, request.authUser!.id);
    return reply.code(201).send({ registered: true });
  });
  app.delete('/v1/push-devices', async (request, reply) => {
    const parsed = z.object({ expoPushToken: pushTokenSchema }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Expo push token.' });
    await pool.query('DELETE FROM push_devices WHERE user_id = $1 AND expo_push_token = $2',
      [request.authUser!.id, parsed.data.expoPushToken]);
    return reply.code(204).send();
  });
};
