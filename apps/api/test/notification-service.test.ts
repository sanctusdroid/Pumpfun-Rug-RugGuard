import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverPendingNotifications } from '../src/notification-service.js';

test('retries a transient Expo ticket rejection with capped exponential backoff', async () => {
  const updates: unknown[][] = [];
  const fakePool = {
    async query(sql: string, values: unknown[] = []) {
      if (sql.includes('FROM push_devices')) {
        return { rows: [{ id: 'device-1', expo_push_token: 'ExpoPushToken[test-device]' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE notification_events SET') && sql.includes('attempt_count = attempt_count + 1')) {
        return { rows: [{ id: 'event-1', mint: 'Mint111111111111111111111111111111111111', title: 'Risk update', body: 'Review token', attempt_count: 1 }], rowCount: 1 };
      }
      if (sql.includes('UPDATE notification_events SET delivery_status = $2')) {
        updates.push(values);
      }
      return { rows: [], rowCount: 1 };
    }
  } as never;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: [{ status: 'error', details: { error: 'MessageRateExceeded' } }]
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    await deliverPendingNotifications(fakePool, 'user-1');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(updates.length, 1);
  assert.equal(updates[0][1], 'queued');
  assert.equal(updates[0][2], 30_000);
  assert.equal(updates[0][3], 'MessageRateExceeded');
});

test('marks an Expo-accepted notification as submitted, not delivered', async () => {
  const updates: string[] = [];
  const fakePool = {
    async query(sql: string) {
      if (sql.includes('FROM push_devices')) {
        return { rows: [{ id: 'device-1', expo_push_token: 'ExpoPushToken[test-device]' }], rowCount: 1 };
      }
      if (sql.includes('attempt_count = attempt_count + 1')) {
        return { rows: [{ id: 'event-2', mint: 'Mint111111111111111111111111111111111111', title: 'Risk update', body: 'Review token', attempt_count: 1 }], rowCount: 1 };
      }
      if (sql.includes("SET delivery_status = 'submitted'")) updates.push(sql);
      return { rows: [], rowCount: 1 };
    }
  } as never;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    data: [{ status: 'ok', id: 'ticket-1' }]
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  try {
    await deliverPendingNotifications(fakePool, 'user-1');
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(updates.length, 1);
  assert.match(updates[0], /submitted_at = NOW\(\)/);
});
