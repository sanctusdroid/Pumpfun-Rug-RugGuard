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
5. The initial database migrations are applied automatically when PostgreSQL creates a new data volume. For an existing volume, apply any new SQL migration manually in numeric order.

## Live Pump.fun launch ingestion

The indexer is opt-in. Set `INDEXER_ENABLED=true` and configure `SOLANA_RPC_HTTP_URL` and `SOLANA_RPC_WS_URL`. The default URLs use Solana's shared public mainnet RPC and are suitable only for development/testing; public endpoints are rate-limited. For sustained production ingestion, configure an RPC provider of your choice. No provider-specific SDK or paid service is required.

The indexer subscribes to logs mentioning the Pump.fun program ID, fetches each transaction at the configured `SOLANA_COMMITMENT` (`confirmed` by default), decodes the Anchor `CreateEvent` payload, and stores the verified launch event. Duplicate mints are ignored. The WebSocket reconnects with bounded exponential backoff. HTTP JSON-RPC requests from the indexer and evidence collector share a per-endpoint queue in the API process. The default pacing is one request start every 200 ms, with up to two bounded retries for HTTP 408/429/5xx and recognized JSON-RPC rate-limit errors. Tune `SOLANA_RPC_MIN_INTERVAL_MS` and `SOLANA_RPC_MAX_RETRIES` for the provider's published limits. This is a conservative per-process guard, not a substitute for provider quotas or distributed coordination across multiple API replicas.

**Coverage limitation:** the indexer resumes live subscriptions after reconnect but does not yet backfill transactions missed while the process or connection was offline. Historical gap recovery remains a separate operational task; do not treat the live feed as a complete chain history.

### On-chain evidence collection

For each newly indexed launch, the API requests parsed mint-account data, token supply, the largest token accounts, and the Pump bonding-curve account from the configured Solana HTTP RPC. Mint/freeze authority status is recorded only when the mint account is owned by the SPL Token or Token-2022 program and parses as a mint. Holder concentration is recorded only when every returned largest token account is valid for the mint and their balances sum to the full mint supply; token accounts are aggregated by wallet owner. If the top-20 account list does not cover the entire supply, concentration remains unknown rather than being estimated.

The collector decodes the stable Pump bonding-curve account prefix and verifies on-curve reserve evidence only when the owner, discriminator, layout, supply match, completion flag, and positive real reserves all validate. Separately, it searches the official PumpSwap AMM program for pool accounts whose base mint matches the launch mint, decodes the documented Pool account prefix, and validates both referenced vaults: each must be an initialized SPL Token/Token-2022 account, have the expected mint, and share the same authority. A migrated pool counts as verified liquidity only when both base and quote vault balances are positive. The pool address, quote mint, and raw reserve amounts are retained as evidence metadata. Missing pools, unsupported RPC responses, malformed pool accounts, or invalid vaults remain unknown; valid pools with an empty side are a failed liquidity check. The collector examines at most 20 matching pool accounts per mint; if more are returned without a positive validated pool, the result remains unknown rather than assuming all pools were checked. These reserve checks are not a guarantee of executable exit liquidity, sufficient market depth, or safe price impact.

Creator history is limited to RugGuard-indexed launches and is not a rug-outcome verdict. Trading distribution samples recent signatures from both the Pump bonding-curve address and, when a validated pool is found, its PumpSwap pool address. Duplicate signatures are removed; transaction history is bounded to 30 signatures per venue and requests are processed in batches of five. A transaction is included only when it contains a successful token-balance delta for the mint and an invocation of the Pump or PumpSwap program. Classification requires at least 20 valid transactions and five distinct wallets across the combined sample. The assessment records which venues contributed evidence. These bounded metrics are not proof of organic trading or absence of wash trading. RPC errors and incomplete coverage remain unknown. The qualified feed may remain empty whenever critical evidence is incomplete; no score is fabricated to meet the 70–99 threshold. The score is a screening quality indicator, not a rug-free probability or guarantee.

### Read-only live Solana validation

To check the real mainnet RPC and evidence decoders for one known launch without starting the indexer or changing the database:

```sh
# From the repository root; provide the mint and its Pump bonding-curve address.
SOLANA_RPC_HTTP_URL=https://api.mainnet-beta.solana.com \
  npm --workspace apps/api run validate:solana -- --mint <MINT_ADDRESS> --bonding-curve <BONDING_CURVE_ADDRESS>
```

The command checks the confirmed slot, verifies the Pump.fun and PumpSwap program accounts are executable, fetches the selected mint's current evidence, samples a bounded set of recent bonding-curve and validated PumpSwap pool transactions, and prints the current quality assessment and blockers as JSON. It is read-only and assesses only the supplied mint; it does not claim historical completeness or prove safety. Use a reliable RPC endpoint because this single-token check includes a filtered PumpSwap pool query and up to 30 transaction lookups. Do not run it in a tight loop against shared public RPC. A valid but incomplete evidence result may correctly remain ineligible.

The public launch endpoints read indexed records:
- `GET /v1/launches?limit=50&offset=0`
- `GET /v1/tokens/:mint`

No launch data is fabricated when the indexer is disabled or has not indexed any events.

## Solana-wide mint discovery

The broader mint listener is opt-in and separate from the Pump.fun launch indexer. Apply migrations 007 and 008 to existing databases, then set `MINT_DISCOVERY_ENABLED=true` while configuring the same `SOLANA_RPC_HTTP_URL` and `SOLANA_RPC_WS_URL` endpoints. It subscribes to both the SPL Token and Token-2022 programs, filters logs for mint initialization instructions before fetching parsed transactions, and stores newly initialized mints in `token_discoveries`. The listener deduplicates by mint, reconnects with bounded backoff, and records token program, authorities, decimals, signer, slot, signature, and observed instruction program IDs. `GET /v1/discoveries?limit=50&offset=0` exposes these raw discoveries.

**Important boundary:** a mint initialization is not proof that a token has launched, has circulating supply, has a liquidity pool, or is tradable. Each new mint is checked with `getTokenSupply`; the raw amount and decimals must validate before `supplyStatus` becomes `positive` or `zero`, otherwise it remains `unavailable`. Launch source attribution is conservative: it requires a successful transaction containing both a supported launchpad instruction and the mint initialization; ambiguous transactions remain `unknown`. The current registry recognizes Pump.fun, Raydium LaunchLab, Meteora DBC, and Moonshot instruction families. For positive-supply Raydium LaunchLab, Meteora DBC, and Moonshot discoveries, the API checks documented Raydium LaunchLab PoolState and Raydium CPMM PoolState layouts, then validates the pool program owner, mint pair, token-program-owned initialized vaults, matching vault authority, and positive raw reserves. The API records `poolStatus=verified` only when those checks pass. This is pool evidence, not proof that a swap can execute: `tradabilityStatus` deliberately remains `unverified` until a separate quote/simulation check is implemented. Non-Pump discoveries do not enter the qualified 70–99 feed or receive a risk score yet. The next gate is to verify executable swap routes and then feed supported non-Pump tokens into the existing risk engine; missing or ambiguous evidence must continue to block eligibility. The live listener uses WebSocket subscriptions; optional bounded recovery can replay signatures missed after the durable checkpoint. Apply migration 009 and see [Solana historical gap recovery](docs/solana-backfill.md). Recovery is opt-in with `SOLANA_BACKFILL_ENABLED=true`, runs only for enabled indexers, and uses `SOLANA_BACKFILL_INTERVAL_MS` (default 15000) and `SOLANA_BACKFILL_BATCH_SIZE` (default 25, maximum 100). The first activation records a current-head baseline rather than crawling the full lifetime of high-volume token programs. Recovery is resumable from PostgreSQL after interruption, but provider history retention and rate limits mean completeness cannot be guaranteed. Run the worker on one API replica; multi-replica distributed checkpoint leasing is not implemented. Token-program subscriptions can be high-volume, so shared public RPC is for development only; use an appropriately provisioned Solana RPC endpoint for sustained ingestion. The shared per-process RPC throttle applies to HTTP requests, but provider quotas and multi-replica coordination remain external concerns.

## Stage 4: watchlists and notifications

Free authenticated accounts can save indexed tokens to a private per-user watchlist. The API stores notification preferences, Expo push tokens, and in-app notification history. Subsequent risk changes can generate deduplicated alerts. Push delivery uses the free Expo Push Service. Configure `EXPO_PUBLIC_EAS_PROJECT_ID` in the mobile app's environment and use an EAS development or production build for remote push. Expo ticket acceptance is recorded as `submitted`, not as proof the device displayed the alert. Apply migration 005 to existing databases before using these endpoints.

## Stage 5: production workers and reliability

Apply migration 006 to existing databases before enabling Stage 5 workers. New Docker database volumes apply numbered migrations during initialization; for an existing volume, run:

```sh
psql "$DATABASE_URL" -f apps/api/migrations/006_production_workers.sql
```

The workers are opt-in and disabled by default. Set `PRODUCTION_WORKERS_ENABLED=true` and configure `SOLANA_RPC_HTTP_URL` to enable:

- **Periodic risk reassessment:** revisits stale indexed launches in bounded batches, oldest/stalest first. Defaults are a five-minute worker interval, a 15-minute staleness threshold, and 25 launches per batch (maximum 100). Each token is isolated so one RPC failure does not stop the rest of the batch. Incomplete evidence remains unknown; it is never treated as safe.
- **Notification retries:** checks queued Expo notifications every 30 seconds by default. Rows are claimed with `FOR UPDATE SKIP LOCKED`, retries use capped exponential backoff, and events are marked failed after eight attempts. Stale `DeviceNotRegistered` push tokens are removed. Expo ticket acceptance is recorded as `submitted`, not confirmed device delivery.

Optional settings:

- `REASSESS_INTERVAL_MS` — reassessment loop interval (default `300000`).
- `RISK_STALE_AFTER_MS` — age after which an assessment is considered stale (default `900000`).
- `REASSESS_BATCH_SIZE` — maximum launches per batch (default `25`, capped at `100`).
- `NOTIFICATION_RETRY_INTERVAL_MS` — notification retry loop interval (default `30000`).

Start with one worker-enabled API replica. Reassessment overlap protection is process-local; notification claiming is coordinated through PostgreSQL row locks. RPC pacing is also process-local, so multiple replicas still share the provider's external quota. Optional bounded Solana signature backfill is documented separately; it does not guarantee recovery beyond the RPC provider's retained history. This stage still does not add external metrics/alerting or proof of push delivery. `GET /health` checks PostgreSQL and returns HTTP 503 when the database is unavailable. Keep workers disabled until migration 006 is applied and the RPC endpoint is configured.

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
