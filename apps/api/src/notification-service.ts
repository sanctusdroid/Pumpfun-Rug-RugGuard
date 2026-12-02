import type { Pool } from 'pg';
type PendingEvent = { id: string; mint: string; title: string; body: string };
type PushTicket = { status?: string; details?: { error?: string } };
export async function deliverPendingNotifications(pool: Pool, userId: string): Promise<void> {
  const devices = await pool.query<{ id: string; expo_push_token: string }>(
    'SELECT id, expo_push_token FROM push_devices WHERE user_id = $1 ORDER BY last_seen_at DESC LIMIT 5', [userId]);
  if (!devices.rowCount) return;
  const pending = await pool.query<PendingEvent>(
    "SELECT id, mint, title, body FROM notification_events WHERE user_id = $1 AND delivery_status = 'queued' ORDER BY created_at ASC LIMIT 20", [userId]);
  if (!pending.rowCount) return;
  const messages = pending.rows.flatMap((event) => devices.rows.map((device) => ({
    to: device.expo_push_token, title: event.title, body: event.body, sound: 'default',
    priority: 'high', data: { mint: event.mint, notificationId: event.id }
  })));
  try {
    const response = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'gzip, deflate' },
      body: JSON.stringify(messages), signal: AbortSignal.timeout(8_000)
    });
    if (!response.ok) return;
    const payload = await response.json() as { data?: PushTicket[] };
    if (!Array.isArray(payload.data) || payload.data.length !== messages.length) return;
    let index = 0;
    for (const event of pending.rows) {
      let accepted = false;
      for (const device of devices.rows) {
        const ticket = payload.data[index++];
        if (ticket?.status === 'ok') accepted = true;
        if (ticket?.details?.error === 'DeviceNotRegistered') await pool.query('DELETE FROM push_devices WHERE id = $1', [device.id]);
      }
      await pool.query(
        "UPDATE notification_events SET delivery_status = $2, submitted_at = CASE WHEN $2 = 'submitted' THEN NOW() ELSE submitted_at END WHERE id = $1 AND delivery_status = 'queued'",
        [event.id, accepted ? 'submitted' : 'failed']);
    }
  } catch {
    // Preserve queued events on transient Expo/network errors for a later retry.
  }
}
