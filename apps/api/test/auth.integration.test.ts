import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { authRoutes } from '../src/auth.js';

const { Pool } = pg;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL must point to the disposable PostgreSQL test database');
}
if (!process.env.JWT_ACCESS_SECRET || Buffer.byteLength(process.env.JWT_ACCESS_SECRET) < 32) {
  throw new Error('JWT_ACCESS_SECRET must be at least 32 bytes for integration tests');
}

const pool = new Pool({ connectionString: databaseUrl, max: 4 });
const app = Fastify();

before(async () => {
  const migration = await readFile(join(process.cwd(), 'migrations/001_auth.sql'), 'utf8');
  await pool.query(migration);
  await pool.query('TRUNCATE TABLE auth_sessions, users CASCADE');
  await app.register(authRoutes, { pool });
  await app.ready();
});

after(async () => {
  await app.close();
  await pool.query('TRUNCATE TABLE auth_sessions, users CASCADE');
  await pool.end();
});

test('free account authentication integration', async (t) => {
  const email = `integration-${randomUUID()}@rugguard.test`;
  const password = 'Correct-Horse-Battery-42!';
  let accessToken = '';
  let refreshToken = '';

  await t.test('rejects invalid registration input', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email, password: 'short' }
    });
    assert.equal(response.statusCode, 400);
  });

  await t.test('registers account and stores only an Argon2id password hash', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: email.toUpperCase(), password }
    });
    assert.equal(response.statusCode, 201);
    const body = response.json();
    assert.equal(body.user.email, email);
    assert.equal(body.tokenType, 'Bearer');
    assert.equal(body.expiresIn, 900);
    assert.ok(body.accessToken);
    assert.ok(body.refreshToken);
    assert.equal(body.user.password_hash, undefined);
    accessToken = body.accessToken;
    refreshToken = body.refreshToken;

    const stored = await pool.query('SELECT email, password_hash FROM users WHERE email = $1', [email]);
    assert.equal(stored.rowCount, 1);
    assert.match(stored.rows[0].password_hash, /^\$argon2id\$/);
    assert.notEqual(stored.rows[0].password_hash, password);

    const session = await pool.query('SELECT token_hash FROM auth_sessions WHERE user_id = (SELECT id FROM users WHERE email = $1)', [email]);
    assert.equal(session.rowCount, 1);
    assert.notEqual(session.rows[0].token_hash, refreshToken);
  });

  await t.test('rejects duplicate email registration', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email, password }
    });
    assert.equal(response.statusCode, 409);
  });

  await t.test('logs in with the correct password and rejects a wrong password', async () => {
    const good = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password }
    });
    assert.equal(good.statusCode, 200);
    assert.ok(good.json().accessToken);
    assert.ok(good.json().refreshToken);

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password: 'Wrong-password-123!' }
    });
    assert.equal(bad.statusCode, 401);
  });

  await t.test('protects /me and accepts a valid bearer access token', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/v1/auth/me' });
    assert.equal(anonymous.statusCode, 401);

    const authenticated = await app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { authorization: `Bearer ${accessToken}` }
    });
    assert.equal(authenticated.statusCode, 200);
    assert.equal(authenticated.json().user.email, email);
  });

  await t.test('rotates refresh tokens and rejects replay of the old token', async () => {
    const oldRefreshToken = refreshToken;
    const rotated = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken }
    });
    assert.equal(rotated.statusCode, 200);
    const body = rotated.json();
    assert.ok(body.accessToken);
    assert.ok(body.refreshToken);
    assert.notEqual(body.refreshToken, oldRefreshToken);
    refreshToken = body.refreshToken;

    const replay = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: oldRefreshToken }
    });
    assert.equal(replay.statusCode, 401);

    // Replaying a rotated token revokes all still-active sessions for the user.
    const afterReplay = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken }
    });
    assert.equal(afterReplay.statusCode, 401);
  });

  await t.test('logout revokes a refresh token', async () => {
    const secondEmail = `logout-${randomUUID()}@rugguard.test`;
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: secondEmail, password }
    });
    assert.equal(registered.statusCode, 201);
    const token = registered.json().refreshToken;

    const logout = await app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      payload: { refreshToken: token }
    });
    assert.equal(logout.statusCode, 204);

    const refresh = await app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: token }
    });
    assert.equal(refresh.statusCode, 401);
  });

  await t.test('rolls back account creation if initial session creation fails', async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION test_reject_auth_session_insert()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced session insert failure';
      END;
      $$;
    `);
    await pool.query(`
      CREATE TRIGGER test_reject_auth_session_insert
      BEFORE INSERT ON auth_sessions
      FOR EACH ROW EXECUTE FUNCTION test_reject_auth_session_insert();
    `);

    const rollbackEmail = `rollback-${randomUUID()}@rugguard.test`;
    try {
      const failed = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        payload: { email: rollbackEmail, password }
      });
      assert.equal(failed.statusCode, 500);
      const account = await pool.query('SELECT id FROM users WHERE email = $1', [rollbackEmail]);
      assert.equal(account.rowCount, 0);
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS test_reject_auth_session_insert ON auth_sessions');
      await pool.query('DROP FUNCTION IF EXISTS test_reject_auth_session_insert()');
    }
  });
});
