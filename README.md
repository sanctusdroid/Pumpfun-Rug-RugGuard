# RugGuard

Evidence-based risk scanning for newly launched pump.fun tokens.

> RugGuard identifies risk signals. It does not guarantee that a token is safe.

## Project structure

- `apps/mobile` — planned Expo / React Native app
- `apps/api` — Node.js API, launch ingestion, risk engine, and authentication
- `packages/shared` — planned shared types and schemas
- `docs` — architecture and deployment documentation

## API development

Requirements: Node.js 22+ and PostgreSQL.

1. Create a PostgreSQL database.
2. Apply the authentication schema: `psql "$DATABASE_URL" -f apps/api/migrations/001_auth.sql`.
3. Apply the session-bound access-token migration: `psql "$DATABASE_URL" -f apps/api/migrations/002_session_bound_access_tokens.sql` (after migration 001 has already been applied). For a fresh database, apply 001 then 002 in order.\n4. Copy `apps/api/.env.example` to `apps/api/.env`.
5. Set `DATABASE_URL`, `JWT_ACCESS_SECRET` (at least 32 random bytes), and the exact same-site browser app origins in `CORS_ORIGINS`.
6. Run `npm install` from the repository root.
7. Start the API with `npm run dev:api`.

Authentication endpoints and token handling are documented in [docs/authentication.md](docs/authentication.md).

## Product policy

RugGuard's current scanning endpoints are public. The authentication work adds free user accounts only; it does not add paid subscriptions, billing, checkout, or premium feature restrictions.
