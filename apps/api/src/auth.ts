import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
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
const REFRESH_COOKIE = 'rugguard_refresh';
const AUTH_RATE_LIMIT = process.env.NODE_ENV === 'test' ? 100 : 5;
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

function allowedBrowserOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return false;
  const allowed = (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

function rejectUntrustedBrowserOrigin(request: FastifyRequest, reply: FastifyReply): boolean {
  const origin = request.headers.origin;
  if (origin && !allowedBrowserOrigin(request)) {
    void reply.code(403).send({ error: 'Origin is not allowed.' });
    return true;
  }
  return false;
}

function setRefreshCookie(reply: FastifyReply, token: string): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  reply.header(
    'Set-Cookie',
    `${REFRESH_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/v1/auth; SameSite=Strict; Max-Age=${REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60}${secure}`
  );
}

function clearRefreshCookie(reply: FastifyReply): void {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  reply.header(
    'Set-Cookie',
    `${REFRESH_COOKIE}=; HttpOnly; Path=/v1/auth; SameSite=Strict; Max-Age=0${secure}`
  );
}

function readRefreshCookie(request: FastifyRequest): string | null {
  const header = request.headers.cookie;
  if (!header) return null;
  const entry = header.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${REFRESH_COOKIE}=`));
  if (!entry) return null;
  try {
    return decodeURIComponent(entry.slice(REFRESH_COOKIE.length + 1));
  } catch {
    return null;
  }
}

async function issueAccessToken(user: AuthUser, sessionId: string): Promise<string> {
  return new SignJWT({ email: user.email, sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(accessSecret());
}

async function createSession(client: PoolClient, user: AuthUser) {
  const refreshToken = randomBytes(48).toString('base64url');
  const tokenHash = digest(refreshToken);
  const inserted = await client.query(
    `INSERT INTO auth_sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 day'))
     RETURNING session_id`,
    [tokenHash, user.id, REFRESH_TOKEN_TTL_DAYS]
  );
  const sessionId = inserted.rows[0].session_id as string;
  return {
    accessToken: await issueAccessToken(user, sessionId),
    refreshToken
  };
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T | null {
  const result = schema.safeParse(body);
  return result.success ? result.data : null;
}

export async function requireAuth(pool: Pool, request: FastifyRequest): Promise<void> {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw Object.assign(new Error('Authentication required'), { statusCode: 401 });
  }
  try {
    const { payload } = await jwtVerify(header.slice(7), accessSecret());
    if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
      throw new Error('Missing token subject or session');
    }
    const active = await pool.query(
      `SELECT 1 FROM auth_sessions
       WHERE session_id = $1 AND user_id = $2
         AND revoked_at IS NULL AND expires_at > NOW()`,
      [payload.sid, payload.sub]
    );
    if (!active.rowCount) throw new Error('Session is no longer active');
    request.authUser = { id: payload.sub, email: String(payload.email ?? '') };
  } catch {
    throw Object.assign(new Error('Invalid, expired, or revoked access token'), { statusCode: 401 });
  }
}

export const authRoutes: FastifyPluginAsync<{ pool: Pool }> = async (app, { pool }) => {
  app.decorateRequest('authUser', null);
  await app.register(rateLimit, {
    global: false,
    max: 5,
    timeWindow: '1 minute'
  });

  app.post('/v1/auth/register', { config: { rateLimit: { max: AUTH_RATE_LIMIT, timeWindow: '1 minute' } } }, async (request, reply) => {
    if (rejectUntrustedBrowserOrigin(request, reply)) return;
    const input = parseBody(registerSchema, request.body);
    if (!input) return reply.code(400).send({ error: 'Invalid email or password. Password must be at least 12 characters.' });

    const email = input.email.toLowerCase();
    const passwordHash = await argon2.hash(input.password, passwordOptions);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
        [email, passwordHash]
      );
      const user = result.rows[0] as AuthUser;
      const tokens = await createSession(client, user);
      await client.query('COMMIT');
      if (allowedBrowserOrigin(request)) {
        setRefreshCookie(reply, tokens.refreshToken);
        return reply.code(201).send({
          user, accessToken: tokens.accessToken, tokenType: 'Bearer',
          expiresIn: ACCESS_TOKEN_TTL_SECONDS
        });
      }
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
    if (rejectUntrustedBrowserOrigin(request, reply)) return;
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
      const safeUser = { id: user.id, email: user.email };
      if (allowedBrowserOrigin(request)) {
        setRefreshCookie(reply, tokens.refreshToken);
        return reply.send({
          user: safeUser, accessToken: tokens.accessToken,
          tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS
        });
      }
      return reply.send({
        user: safeUser, ...tokens, tokenType: 'Bearer',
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
    if (rejectUntrustedBrowserOrigin(request, reply)) return;
    const browser = Boolean(request.headers.origin);
    const supplied = browser ? readRefreshCookie(request) : parseBody(refreshSchema, request.body)?.refreshToken;
    const input = parseBody(refreshSchema, { refreshToken: supplied });
    if (!input) return reply.code(400).send({ error: 'Invalid refresh token.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tokenHash = digest(input.refreshToken);
      const found = await client.query(
        `SELECT s.token_hash, s.session_id, s.user_id, s.expires_at, s.revoked_at, u.email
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
        await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [session.user_id]);
        await client.query('COMMIT');
        if (browser) clearRefreshCookie(reply);
        return reply.code(401).send({ error: 'Refresh token reuse detected. Please sign in again.' });
      }

      await client.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1', [tokenHash]);
      const user: AuthUser = { id: session.user_id, email: session.email };
      const tokens = await createSession(client, user);
      await client.query('COMMIT');
      if (browser) {
        setRefreshCookie(reply, tokens.refreshToken);
        return reply.send({
          user, accessToken: tokens.accessToken, tokenType: 'Bearer',
          expiresIn: ACCESS_TOKEN_TTL_SECONDS
        });
      }
      return reply.send({ user, ...tokens, tokenType: 'Bearer', expiresIn: ACCESS_TOKEN_TTL_SECONDS });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/v1/auth/logout', async (request, reply) => {
    if (rejectUntrustedBrowserOrigin(request, reply)) return;
    const browser = Boolean(request.headers.origin);
    const supplied = browser ? readRefreshCookie(request) : parseBody(refreshSchema, request.body)?.refreshToken;
    const input = parseBody(refreshSchema, { refreshToken: supplied });
    if (input) {
      await pool.query(
        'UPDATE auth_sessions SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL',
        [digest(input.refreshToken)]
      );
    }
    if (browser) clearRefreshCookie(reply);
    return reply.code(204).send();
  });

  app.get('/v1/auth/me', { preHandler: (request) => requireAuth(pool, request) }, async (request) => {
    const result = await pool.query(
      'SELECT id, email, created_at FROM users WHERE id = $1',
      [request.authUser!.id]
    );
    if (!result.rowCount) throw Object.assign(new Error('User no longer exists'), { statusCode: 401 });
    return { user: result.rows[0] };
  });
};
