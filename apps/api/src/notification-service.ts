import type { Pool } from 'pg';

type PendingEvent = { id: string; mint: string; title: string; body: string; attempt_count: number };
type PushTicket = { status?: string; details?: { error?: string } };

const MAX_ATTEMPTS = 8;

function retryDelayMs(attempt: number): number {
  return Math.min(60 * 60_000, 30_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 7));
}

export async function deliverPendingNotifications(pool: Pool, userId: string): Promise<void> {
  const devices = await pool.query<{ id: string; expo_push_token: string }>(
    'SELECT id, expo_push_token FROM push_devices WHERE user_id = $1 ORDER BY last_seen_at DESC LIMIT 5', [userId]);
  if (!devices.rowCount) return;

  // Claim due events atomically so overlapping API requests/workers do not submit
  // the same queue row at the same time. A timed-out request is retried later.
  const pending = await pool.query<PendingEvent>(
    `UPDATE notification_events SET
       attempt_count = attempt_count + 1,
       next_attempt_at = NOW() + INTERVAL '2 minutes'
     WHERE id IN (
       SELECT id FROM notification_events
       WHERE user_id = $1 AND delivery_status = 'queued'
         AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
         AND attempt_count < $2
       ORDER BY created_at ASC
       LIMIT 20
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, mint, title, body, attempt_count`,
    [userId, MAX_ATTEMPTS]);
  if (!pending.rowCount) return;

  const messages = pending.rows.flatMap((event) => devices.rows.map((device) => ({
    to: device.expo_push_token, title: event.title, body: event.body, sound: 'default',
    priority: 'high', data: { mint: event.mint, notificationId: event.id }
  })));

  const scheduleRetry = async (event: PendingEvent, reason: string) => {
    const exhausted = event.attempt_count >= MAX_ATTEMPTS;
    await pool.query(
      `UPDATE notification_events SET delivery_status = $2,
         next_attempt_at = CASE WHEN $2 = 'queued' THEN NOW() + ($3 * INTERVAL '1 millisecond') ELSE NULL END,
         last_error = $4
       WHERE id = $1 AND delivery_status = 'queued'`,
      [event.id, exhausted ? 'failed' : 'queued', retryDelayMs(event.attempt_count), reason.slice(0, 500)]);
  };

  try {
    const response = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'gzip, deflate' },
      body: JSON.stringify(messages), signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) {
      for (const event of pending.rows) await scheduleRetry(event, `Expo HTTP ${response.status}`);
      return;
    }
    const payload = await response.json() as { data?: PushTicket[] };
    if (!Array.isArray(payload.data) || payload.data.length !== messages.length) {
      for (const event of pending.rows) await scheduleRetry(event, 'Malformed Expo push response');
      return;
    }
    let index = 0;
    for (const event of pending.rows) {
      let accepted = false;
      let lastError = 'Expo did not accept the push ticket';
      for (const device of devices.rows) {
        const ticket = payload.data[index++];
        if (ticket?.status === 'ok') accepted = true;
        if (ticket?.details?.error === 'DeviceNotRegistered') {
          await pool.query('DELETE FROM push_devices WHERE id = $1', [device.id]);
          lastError = 'DeviceNotRegistered';
        } else if (ticket?.details?.error) {
          lastError = ticket.details.error;
        }
      }
      if (accepted) {
        await pool.query(
          `UPDATE notification_events SET delivery_status = 'submitted',
             submitted_at = NOW(), next_attempt_at = NULL, last_error = NULL
           WHERE id = $1 AND delivery_status = 'queued'`, [event.id]);
      } else {
        await scheduleRetry(event, lastError);
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Unknown Expo/network error';
    for (const event of pending.rows) await scheduleRetry(event, reason);
  }
}
