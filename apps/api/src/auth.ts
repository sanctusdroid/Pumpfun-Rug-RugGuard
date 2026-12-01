import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';

const registerSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(12).max(128)
});
const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128)
});
const refreshSchema = z.object({ refreshToken: z.string().min(64).max(256) });

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_TTL_DAYS = 30;
const passwordOptions = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1
};

type AuthUser = { id: string; email: string };
declare module 'fastify' {
  interface FastifyRequest {
    authUser: AuthUser | null;
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function accessSecret(): Uint8Array {
  const value = process.env.JWT_ACCESS_SECRET;
  if (!value || Buffer.byteLength(value) < 32) {
    throw new Error('JWT_ACCESS_SECRET must contain at least 32 bytes');
  }
  return new TextEncoder().encode(value);
}

async function issueAccessToken(user: AuthUser): Promise<string> {
  return new SignJWT({ email: user.email })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(accessSecret());
}

async function createSession(client: PoolClient, user: AuthUser) {
  const refreshToken = randomBytes(48).toString('base64url');
  const tokenHash = digest(refreshToken);
  await client.query(
    `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 day'))`,
    [tokenHash, user.id, REFRESH_TOKEN_TTL_DAYS]
  );
  return { accessToken: await issueAccessToken(user), refreshToken };
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T | null {
  const result = schema.safeParse(body);
  return result.success ? result.data : null;
}

async function requireAuth(request: FastifyRequest): Promise<void> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
  }
  try {
    const { payload } = await jwtVerify(header.slice(7), accessSecret());
    if (typeof payload.sub !== 'string') throw new Error('Missing subject');
    request.authUser = { id: payload.sub, email: String(payload.email ?? '') };
  } catch {
    throw Object.assign(new Error('Invalid or expired access token'), { statusCode: 401 });
  }
}

export const authRoutes: FastifyPluginAsync<{ pool: Pool }> = async (app, { pool }) => {
  app.decorateRequest('authUser', null);
  await app.register(rateLimit, {
    global: false,
    max: 5,
    timeWindow: '1 minute'
  });

  app.post('/v1/auth/register', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = parseBody(registerSchema, request.body);
    if (!input) return reply.code(400).send({ error: 'Invalid email or password. Password must be at least 12 characters.' });

    const email = input.email.toLowerCase();
    const passwordHash = await argon2.hash(input.password, passwordOptions);
    const client = await pool.connect();
    try {
      // Create the account and its first refresh session atomically. If either
      // insert or token creation fails, neither record is committed.
      await client.query('BEGIN');
      const result = await client.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
        [email, passwordHash]
      );
      const user = result.rows[0] as AuthUser;
      const tokens = await createSession(client, user);
      await client.query('COMMIT');
      return reply.code(201).send({ user, ...tokens, tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS });
    } catch (error: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((error as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'An account with this email already exists.' });
      }
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/v1/auth/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (request, reply) => {
    const input = parseBody(loginSchema, request.body);
    if (!input) return reply.code(400).send({ error: 'Invalid email or password.' });

    const result = await pool.query(
      'SELECT id, email, password_hash FROM users WHERE email = $1',
      [input.email.toLowerCase()]
    );
    const user = result.rows[0] as (AuthUser & { password_hash: string }) | undefined;
    const valid = user ? await argon2.verify(user.password_hash, input.password) : false;
    if (!user || !valid) return reply.code(401).send({ error: 'Invalid email or password.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tokens = await createSession(client, user);
      await client.query('COMMIT');
      return reply.send({
        user: { id: user.id, email: user.email },
        ...tokens,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS
      });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/v1/auth/refresh', async (request, reply) => {
    const input = parseBody(refreshSchema, request.body);
    if (!input) return reply.code(400).send({ error: 'Invalid refresh token.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tokenHash = digest(input.refreshToken);
      const found = await client.query(
        `SELECT s.token_hash, s.user_id, s.expires_at, s.revoked_at, u.email
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 FOR UPDATE OF s`,
        [tokenHash]
      );
      const session = found.rows[0];
      if (!session || new Date(session.expires_at).getTime() <= Date.now()) {
        await client.query('ROLLBACK');
        return reply.code(401).send({ error: 'Invalid or expired refresh token.' });
      }
      if (session.revoked_at) {
        // A rotated token was replayed: revoke every session for this account.
        await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [session.user_id]);
        await client.query('COMMIT');
        return reply.code(401).send({ error: 'Refresh token reuse detected. Please sign in again.' });
      }

      await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1', [tokenHash]);
      const user: AuthUser = { id: session.user_id, email: session.email };
      const tokens = await createSession(client, user);
      await client.query('COMMIT');
      return reply.send({ user, ...tokens, tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/v1/auth/logout', async (request, reply) => {
    const input = parseBody(refreshSchema, request.body);
    if (input) {
      await pool.query(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL',
        [digest(input.refreshToken)]
      );
    }
    return reply.code(204).send();
  });

  app.get('/v1/auth/me', { preHandler: requireAuth }, async (request) => {
    const result = await pool.query(
      'SELECT id, email, created_at FROM users WHERE id = $1',
      [request.authUser!.id]
    );
    if (!result.rowCount) throw Object.assign(new Error('User no longer exists'), { statusCode: 401 });
    return { user: result.rows[0] };
  });
};
