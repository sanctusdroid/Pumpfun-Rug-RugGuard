# RugGuard

Evidence-based risk scanning for newly launched pump.fun tokens.

> RugGuard identifies risk signals. It does not guarantee that a token is safe.

## MVP architecture

- `apps/mobile` — Expo / React Native launch feed
- `apps/api` — Fastify API, authentication and risk services
- PostgreSQL — persistent application data
- Docker Compose — local PostgreSQL and API services
- `docs` — architecture, security and setup documentation

## Requirements

- Node.js 22+
- npm 10+
- Docker Desktop or Docker Engine with the Compose plugin
- Expo Go for a physical-device preview, or an Android/iOS simulator

## Quick start with Docker

1. Copy the root environment template: `cp .env.example .env`.
2. Replace `JWT_ACCESS_SECRET` with at least 32 random bytes. The sample database password is for local development only.
3. Start PostgreSQL and the API: `docker compose up --build`.
4. Check the API: `curl http://localhost:3001/health`.
5. The initial database migrations are applied automatically when PostgreSQL creates a new data volume. If you already have a volume, apply new migrations manually in numeric order.

The database container runs `apps/api/migrations/001_auth.sql` and `002_session_bound_access_tokens.sql` on first initialization.

## Run the Expo app

1. Install workspace dependencies from the repository root: `npm install`.
2. Copy `apps/mobile/.env.example` to `apps/mobile/.env`.
3. Set `EXPO_PUBLIC_API_URL` to an address reachable from the device:
   - Android emulator: `http://10.0.2.2:3001`
   - iOS simulator: `http://localhost:3001`
   - Physical phone: use your development computer's LAN IP address.
4. Start Expo: `npm run dev:mobile`.

For local API development without Docker, set `DATABASE_URL` and `JWT_ACCESS_SECRET` in `apps/api/.env`, apply migrations 001 then 002, and run `npm run dev:api`.

## Quality checks

- API build: `npm run build --workspace apps/api`
- Mobile type check: `npm run typecheck --workspace apps/mobile`
- Tests: `npm test`
- Dependency audit: `npm audit --audit-level=high`

## Product policy

Launch scanning and user accounts are free. This MVP does not include paid subscriptions, billing, checkout, or premium feature restrictions.

## Current implementation status

The foundation stage provides the Expo launch-feed shell, the existing API/authentication service, PostgreSQL initialization and Docker-based local development. Live Solana ingestion, risk scoring, watchlists and notifications are delivered in subsequent stages.
