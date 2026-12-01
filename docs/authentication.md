# RugGuard authentication (free)

Authentication is an account-security feature, not a paid tier. There is no billing, subscription, checkout, or premium feature gate in this design. Public token-risk scanning endpoints remain public; only account-specific endpoints require a signed-in user.

## Components

- Fastify routes in `apps/api/src/auth.ts` handle registration, login, refresh, logout, and the current-user endpoint.
- Zod validates request bodies.
- Argon2id hashes passwords. Plaintext passwords are never stored.
- PostgreSQL stores users and refresh-session records.
- Short-lived JWT access tokens authenticate API requests.
- Opaque refresh tokens are generated with a cryptographically secure random generator. Only SHA-256 hashes are stored in PostgreSQL.
- Fastify rate limiting constrains registration and login attempts.

## Request flow

1. A client submits email and password to `POST /v1/auth/register` or `POST /v1/auth/login` over HTTPS.
2. The API validates the payload. Registration hashes the password with Argon2id, then creates the user and first refresh session in one PostgreSQL transaction. If either operation fails, the transaction is rolled back. Login verifies the submitted password against the stored hash.
3. The API returns a 15-minute JWT access token and a random 30-day refresh token to native clients. For allowlisted browser Origins, it instead places the refresh token in an HttpOnly cookie and omits it from the response body.
4. The client sends the access token as `Authorization: Bearer <accessToken>` to protected endpoints such as `GET /v1/auth/me`.
5. When the access token expires, native clients send the refresh token in the request body; browser clients send the HttpOnly cookie to `POST /v1/auth/refresh`. The old refresh token and its associated access token are revoked and replaced. Reuse of a revoked refresh token revokes all sessions for that account.
6. `POST /v1/auth/logout` revokes the submitted refresh token (or browser cookie). The session-bound access token is rejected immediately after revocation.

## Token and credential handling

- Passwords: Argon2id hash only; never log passwords or return password hashes.
- Access tokens: signed with `JWT_ACCESS_SECRET`; 15-minute expiry; include the issuing session ID and are checked against the active PostgreSQL session on every protected request. Rotating or revoking a session immediately invalidates its access tokens. Keep the secret only on the API server.
- Refresh tokens: random opaque values; store only their SHA-256 digest; rotate on use; revoke on logout.
- Native clients: receive the refresh token in the response body and store it in platform secure storage (iOS Keychain / Android Keystore-backed storage), not ordinary preferences.\n- Browser clients: when the request Origin exactly matches an entry in `CORS_ORIGINS`, the API sets the refresh token as an HttpOnly cookie (`Path=/v1/auth`, `SameSite=Strict`, `Secure` in production) and omits it from the JSON body. Browser refresh and logout use that cookie; JavaScript cannot read it. Configure a same-site browser app/API deployment and send credentials with browser requests. Untrusted browser Origins are rejected. Do not weaken SameSite or allow broad wildcard origins.
- Transport: HTTPS is required in production.
- Database: use a least-privilege PostgreSQL account and encrypted backups.

## Endpoints

| Method | Path | Access |
|---|---|---|
| POST | `/v1/auth/register` | Public |
| POST | `/v1/auth/login` | Public, rate limited |
| POST | `/v1/auth/refresh` | Public with refresh token |
| POST | `/v1/auth/logout` | Public with refresh token |
| GET | `/v1/auth/me` | Bearer access token |

## Integration tests

The API integration suite is in `apps/api/test/auth.integration.test.ts`. It runs against a disposable PostgreSQL database, applies both auth migrations, and exercises registration, password hashing, duplicate accounts, login, protected profile access, refresh rotation and replay detection, immediate access-token revocation, browser cookie refresh and logout, origin rejection, and registration rollback. GitHub Actions provisions PostgreSQL 16 for every relevant pull request run. To run locally, set `DATABASE_URL` to a dedicated disposable test database and set `JWT_ACCESS_SECRET` to a random value of at least 32 bytes, then run `npm install` and `npm test` from the repository root. The test suite applies both migrations and truncates `users` and `auth_sessions`; never point it at a production or shared database.

## Setup

1. Create a PostgreSQL database.
2. Apply `apps/api/migrations/001_auth.sql`, then `apps/api/migrations/002_session_bound_access_tokens.sql`, in that order.
3. Copy `apps/api/.env.example` to `apps/api/.env` and set `DATABASE_URL` and a randomly generated `JWT_ACCESS_SECRET` of at least 32 bytes.
4. Install dependencies from the repository root with `npm install`.
5. Start the API with `npm run dev:api`.

This first increment intentionally does not implement email verification, password reset, MFA, social login, or subscriptions. Add those only when their product and operational requirements are ready.
