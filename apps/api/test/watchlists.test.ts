import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { watchlistRoutes } from '../src/watchlists.js';

const secretValue = process.env.JWT_ACCESS_SECRET ?? 'integration-test-secret-at-least-32-bytes-long';
process.env.JWT_ACCESS_SECRET = secretValue;
const secret = new TextEncoder().encode(secretValue);
const mint = '11111111111111111111111111111111';
const saved = new Map<string, Set<string>>();
const launches = new Set([mint]);

async function token(userId: string) {
  return new SignJWT({ email: userId + '@rugguard.test', sid: 'session-' + userId })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setIssuedAt()
    .setExpirationTime('15m').sign(secret);
}

const fakePool = {
  async query(sql: string, values: unknown[] = []) {
    if (sql.includes('FROM auth_sessions')) return { rows: [{ ok: 1 }], rowCount: 1 };
    const userId = String(values[0] ?? '');
    if (sql.includes('FROM user_watchlist w')) {
      const rows = [...(saved.get(userId) ?? [])].map((value) => ({ mint: value, name: 'Test token', symbol: 'TST' }));
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('INSERT INTO user_watchlist')) {
      const tokenMint = String(values[1]);
      if (!launches.has(tokenMint)) return { rows: [], rowCount: 0 };
      const list = saved.get(userId) ?? new Set<string>();
      const existed = list.has(tokenMint); list.add(tokenMint); saved.set(userId, list);
      return { rows: existed ? [] : [{ mint: tokenMint }], rowCount: existed ? 0 : 1 };
    }
    if (sql.includes('SELECT 1 FROM launches')) {
      const exists = launches.has(String(values[0]));
      return { rows: exists ? [{ ok: 1 }] : [], rowCount: exists ? 1 : 0 };
    }
    if (sql.includes('DELETE FROM user_watchlist')) {
      saved.get(userId)?.delete(String(values[1])); return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
} as never;

test('watchlists are private to the authenticated user and duplicate saves are idempotent', async () => {
  saved.clear();
  const app = Fastify();
  await app.register(watchlistRoutes, { pool: fakePool });
  await app.ready();
  const userA = await token('user-a');
  const userB = await token('user-b');
  try {
    const anonymous = await app.inject({ method: 'GET', url: '/v1/watchlist' });
    assert.equal(anonymous.statusCode, 401);

    const add = await app.inject({ method: 'POST', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userA }, payload: { mint } });
    assert.equal(add.statusCode, 201);
    const duplicate = await app.inject({ method: 'POST', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userA }, payload: { mint } });
    assert.equal(duplicate.statusCode, 200);

    const privateToA = await app.inject({ method: 'GET', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userA } });
    const privateToB = await app.inject({ method: 'GET', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userB } });
    assert.equal(privateToA.json().data.length, 1);
    assert.equal(privateToB.json().data.length, 0);

    await app.inject({ method: 'DELETE', url: '/v1/watchlist/' + mint, headers: { authorization: 'Bearer ' + userB } });
    const stillSaved = await app.inject({ method: 'GET', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userA } });
    assert.equal(stillSaved.json().data.length, 1);

    const removed = await app.inject({ method: 'DELETE', url: '/v1/watchlist/' + mint, headers: { authorization: 'Bearer ' + userA } });
    assert.equal(removed.statusCode, 204);
    const empty = await app.inject({ method: 'GET', url: '/v1/watchlist', headers: { authorization: 'Bearer ' + userA } });
    assert.equal(empty.json().data.length, 0);
  } finally { await app.close(); }
});
