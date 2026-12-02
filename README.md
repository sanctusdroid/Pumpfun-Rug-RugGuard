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
2. Replace `JWT_ACCESS_SECRET` with at least 32 random bytes and change the sample database password.
3. Start PostgreSQL and the API: `docker compose up --build`.
4. Check the API: `curl http://localhost:3001/health`.
5. The initial database migrations are applied automatically when PostgreSQL creates a new data volume. For an existing volume, apply any new SQL migration manually in numeric order, for example `psql "$DATABASE_URL" -f apps/api/migrations/004_risk_assessments.sql`.

The database container applies all numbered migrations (001–005) on first initialization. For an existing volume, apply migration 005 manually: `psql "$DATABASE_URL" -f apps/api/migrations/005_watchlists_notifications.sql`.

## Live Pump.fun launch ingestion

The indexer is opt-in. Set `INDEXER_ENABLED=true` and configure `SOLANA_RPC_HTTP_URL` and `SOLANA_RPC_WS_URL`. The default URLs use Solana's shared public mainnet RPC and are suitable only for development/testing; public endpoints are rate-limited. For sustained production ingestion, configure an RPC provider of your choice. No provider-specific SDK or paid service is required.

The indexer subscribes to logs mentioning the Pump.fun program ID, fetches each transaction at the configured `SOLANA_COMMITMENT` (`confirmed` by default), decodes the Anchor `CreateEvent` payload, and stores the verified launch event. Duplicate mints are ignored. The WebSocket reconnects with bounded exponential backoff. HTTP JSON-RPC requests from the indexer and evidence collector share a per-endpoint queue in the API process. The default pacing is one request start every 200 ms, with up to two bounded retries for HTTP 408/429/5xx and recognized JSON-RPC rate-limit errors. Tune `SOLANA_RPC_MIN_INTERVAL_MS` and `SOLANA_RPC_MAX_RETRIES` for the provider's published limits. This is a conservative per-process guard, not a substitute for provider quotas or distributed coordination across multiple API replicas.

**Coverage limitation:** this first indexer slice resumes live subscriptions after reconnect but does not backfill transactions missed while the process or connection was offline. A later checkpointed backfill worker is needed for gap-free historical coverage. Event fields not yet modeled individually are retained as base64 trailing event data.

### On-chain evidence collection

For each newly indexed launch, the API requests parsed mint-account data, token supply, the largest token accounts, and the Pump bonding-curve account from the configured Solana HTTP RPC. Mint/freeze authority status is recorded only when the mint account is owned by the SPL Token or Token-2022 program and parses as a mint. Holder concentration is recorded only when every returned largest token account is valid for the mint and their balances sum to the full mint supply; token accounts are aggregated by wallet owner. If the top-20 account list does not cover the entire supply, concentration remains unknown rather than being estimated.

The collector decodes the stable Pump bonding-curve account prefix (discriminator, real token reserves, real SOL reserves, total supply, and completion flag). It verifies on-curve liquidity evidence only when the account is Pump-owned, the discriminator and layout are valid, the curve supply matches the mint supply, the curve is not complete, and both real reserve balances are positive. Separately, it searches the official PumpSwap AMM program for pool accounts whose base mint matches the launch mint, decodes the documented Pool account prefix, and validates both referenced vaults: each must be an initialized SPL Token/Token-2022 account, have the expected mint, and share the same authority. A migrated pool counts as verified liquidity only when both base and quote vault balances are positive. The pool address, quote mint, and raw reserve amounts are retained as evidence metadata. Missing pools, unsupported RPC responses, malformed pool accounts, or invalid vaults remain unknown; valid pools with an empty side are a failed liquidity check. The collector examines at most 20 matching pool accounts per mint; if more are returned without a positive validated pool, the result remains unknown rather than assuming all pools were checked. These reserve checks are not a guarantee of executable exit liquidity, sufficient market depth, or safe price impact. Creator history and trading distribution remain separate signals. Creator-history evidence now reports the number of earlier launches and earliest observed launch time for the creator from this indexer's own `launches` table. This is explicitly partial indexed history, not a complete wallet history or a rug-outcome verdict; `creatorHistoryClear` remains unknown until reliable outcome data exists. Trading distribution samples up to 30 recent transactions mentioning the bonding curve, parses token-balance changes, and reports sample size, unique wallets, and the largest wallet's share of observed token activity. It only marks distribution healthy/unhealthy after at least 20 valid Pump-program transactions and five distinct wallets; smaller, malformed, unavailable, or incomplete samples remain unknown. A missing or unhealthy trading-distribution result is a critical eligibility blocker, even if the numerical quality score would otherwise pass. These bounded metrics are screening signals, not proof of organic trading or absence of wash trading. RPC errors and incomplete coverage remain unknown. The qualified feed may remain empty whenever critical evidence is incomplete; no score is fabricated to meet the 70–99 threshold. The discovery endpoint continues to return only tokens with a verified 70–99 quality score. That score is a screening quality indicator, not a rug-free probability or guarantee.

The public launch endpoints read indexed records:
- `GET /v1/launches?limit=50&offset=0`
- `GET /v1/tokens/:mint`

No launch data is fabricated when the indexer is disabled or has not indexed any events.

## Stage 4: watchlists and notifications

Sign in or create a free account in the Expo app. Save indexed tokens to a private per-user watchlist; duplicate saves are idempotent and users can only read or remove their own entries. The API stores notification preferences, Expo push tokens, and in-app notification history. On subsequent risk-assessment changes, watched users can receive deduplicated alerts for score/evidence changes, newly detected critical blockers, or loss of 70–99 eligibility. The first assessment does not generate a change alert. Push delivery uses the free Expo Push Service; register a device from the Alerts tab after granting OS notification permission. Configure `EXPO_PUBLIC_EAS_PROJECT_ID` with the project ID from your own Expo/EAS project and use an EAS development or production build for remote push. Expo acceptance is recorded as `submitted`, not as proof the device displayed the alert. If no device token is registered, the event remains queued. This MVP does not yet run a periodic reassessment scheduler: notifications are generated when the indexer or another caller writes a later assessment. Apply migration 005 to existing databases before using these endpoints.

## Run the Expo app

1. Install workspace dependencies from the repository root: `npm install`.
2. Copy `apps/mobile/.env.example` to `apps/mobile/.env`.
3. Set `EXPO_PUBLIC_API_URL` to an address reachable from the device:
   - Android emulator: `http://10.0.2.2:3001`
   - iOS simulator: `http://localhost:3001`
   - Physical phone: use your development computer's LAN IP address.
4. Start Expo: `npm run dev:mobile`.

For local API development without Docker, set `DATABASE_URL` and `JWT_ACCESS_SECRET` in `apps/api/.env`, apply migrations 001 through 005, and run `npm run dev:api`.

## Quality checks

- API build: `npm run build --workspace apps/api`
- Mobile type check: `npm run typecheck --workspace apps/mobile`
- Tests: `npm test`
- Dependency audit: `npm audit --audit-level=high`

## Product policy

Launch scanning and user accounts are free. This MVP does not include paid subscriptions, billing, checkout, or premium feature restrictions.

## Current implementation status

The foundation stage provides the Expo app, API/authentication service, PostgreSQL and Docker setup. Stage 2 adds live Pump.fun creation-event ingestion and a database-backed launch feed. The selective-discovery scoring foundation adds versioned risk assessments and filters the app feed to eligible 70–99 quality-score candidates. The evidence collectors verify mint/freeze authority, complete holder-concentration coverage, active Pump bonding-curve or validated PumpSwap pool reserves, indexed creator launch history, and a bounded recent trading-distribution sample. Creator rug outcomes remain unknown because indexed launch counts do not establish whether prior tokens rugged. Stage 4 adds authenticated per-user watchlists, notification controls, in-app alert history, and Expo push delivery for subsequent assessment changes.
