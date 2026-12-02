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
5. The database container applies numbered migrations on first initialization. Existing database volumes must apply each newly added migration once, in numeric order.

## Live Pump.fun launch ingestion

The indexer is opt-in. Set `INDEXER_ENABLED=true` and configure `SOLANA_RPC_HTTP_URL` and `SOLANA_RPC_WS_URL`. The default URLs use Solana's shared public mainnet RPC and are suitable only for development/testing; public endpoints are rate-limited. For sustained production ingestion, configure an RPC provider of your choice. No provider-specific SDK or paid service is required.

The indexer subscribes to logs mentioning the Pump.fun program ID, fetches each transaction at the configured `SOLANA_COMMITMENT` (`confirmed` by default), decodes the Anchor `CreateEvent` payload, and stores the verified launch event. Duplicate mints are ignored. The WebSocket reconnects with bounded exponential backoff.

**Coverage limitation:** this indexer resumes live subscriptions after reconnect but does not yet backfill transactions missed while the process or connection was offline. Historical gap recovery remains a separate operational task; do not treat the live feed as a complete chain history.

### On-chain evidence collection

For each newly indexed launch, the API requests parsed mint-account data, token supply, the largest token accounts, and the Pump bonding-curve account from the configured Solana HTTP RPC. Mint/freeze authority status is recorded only when the mint account is owned by the SPL Token or Token-2022 program and parses as a mint. Holder concentration is recorded only when every returned largest token account is valid for the mint and their balances sum to the full mint supply; token accounts are aggregated by wallet owner. If the top-20 account list does not cover the entire supply, concentration remains unknown rather than being estimated.

The collector decodes the stable Pump bonding-curve account prefix and verifies on-curve reserve evidence only when the owner, discriminator, layout, supply match, completion flag, and positive real reserves all validate. This is not a guarantee of executable exit liquidity or migrated PumpSwap liquidity. Creator history is limited to RugGuard-indexed launches and is not a rug-outcome verdict. Trading distribution samples up to 30 recent transactions and only classifies after at least 20 valid Pump-program transactions and five distinct wallets. These bounded metrics are not proof of organic trading or absence of wash trading. RPC errors and incomplete coverage remain unknown. The qualified feed may remain empty whenever critical evidence is incomplete; no score is fabricated to meet the 70–99 threshold. The score is a screening quality indicator, not a rug-free probability or guarantee.

Public launch endpoints:
- `GET /v1/launches?limit=50&offset=0`
- `GET /v1/tokens/:mint`

## Stage 4: watchlists and notifications

Free authenticated accounts can save indexed tokens to a private per-user watchlist. The API stores notification preferences, Expo push tokens, and in-app notification history. Subsequent risk changes can generate deduplicated alerts. Push delivery uses the free Expo Push Service. Configure `EXPO_PUBLIC_EAS_PROJECT_ID` in the mobile app's environment and use an EAS development or production build for remote push. Expo ticket acceptance is recorded as `submitted`, not as proof the device displayed the alert. Apply migration 005 to existing databases before using these endpoints.

## Stage 5: production workers and reliability

Apply migration 006 to existing databases before enabling Stage 5 workers:

```sh
psql "$DATABASE_URL" -f apps/api/migrations/006_production_workers.sql
```

Set `PRODUCTION_WORKERS_ENABLED=true` to enable two bounded background loops in the API process:

- **Periodic reassessment:** scans oldest/stalest indexed launches in batches (default 25), refreshing on-chain evidence every 15 minutes by default. Each launch is assessed independently; transient errors are logged and do not mark missing evidence as safe. Reassessment can generate watchlist alerts when evidence changes.
- **Notification retry:** checks queued Expo notifications every 30 seconds by default. Events are claimed with row locking to avoid concurrent submissions, retried with capped exponential backoff, and marked failed after eight attempts. Expo's `DeviceNotRegistered` response removes the stale device token. `submitted` means Expo accepted a ticket, not confirmed device delivery.

Tune `REASSESS_INTERVAL_MS`, `RISK_STALE_AFTER_MS`, `REASSESS_BATCH_SIZE` (maximum 100), and `NOTIFICATION_RETRY_INTERVAL_MS` as needed. Workers are disabled by default. Run one API worker-enabled replica initially: reassessment has an in-process overlap guard, while notification rows use database row locks. This release does not yet provide a historical launch backfill worker or external metrics/alerting; WebSocket downtime can still create launch-history gaps. `GET /health` now checks PostgreSQL and returns HTTP 503 when the database is unavailable.

## Run the Expo app

1. Install workspace dependencies from the repository root: `npm install`.
2. Copy `apps/mobile/.env.example` to `apps/mobile/.env`.
3. Set `EXPO_PUBLIC_API_URL` to an address reachable from the device (Android emulator: `http://10.0.2.2:3001`; iOS simulator: `http://localhost:3001`; physical phone: your development computer's LAN IP).
4. Start Expo: `npm run dev:mobile`.

## Quality checks

- API build: `npm run build --workspace apps/api`
- Mobile type check: `npm run typecheck --workspace apps/mobile`
- Tests: `npm test`
- Dependency audit: `npm audit --audit-level=high`

## Product policy

Launch scanning and user accounts are free. This MVP does not include paid subscriptions, billing, checkout, or premium feature restrictions.
