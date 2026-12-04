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

Creator history is limited to RugGuard-indexed launches and is not a rug-outcome verdict. Trading distribution samples up to 30 recent transactions and only classifies after at least 20 valid Pump-program transactions and five distinct wallets. These bounded metrics are not proof of organic trading or absence of wash trading. RPC errors and incomplete coverage remain unknown. The qualified feed may remain empty whenever critical evidence is incomplete; no score is fabricated to meet the 70–99 threshold. The score is a screening quality indicator, not a rug-free probability or guarantee.

### Read-only live Solana validation

To check the real mainnet RPC and evidence decoders for one known launch without starting the indexer or changing the database:

```sh
# From the repository root; provide the mint and its Pump bonding-curve address.
SOLANA_RPC_HTTP_URL=https://api.mainnet-beta.solana.com \
  npm --workspace apps/api run validate:solana -- --mint <MINT_ADDRESS> --bonding-curve <BONDING_CURVE_ADDRESS>
```

The command checks the confirmed slot, verifies the Pump.fun and PumpSwap program accounts are executable, fetches the selected mint's current evidence, samples a bounded set of recent bonding-curve transactions, and prints the current quality assessment and blockers as JSON. It is read-only and assesses only the supplied mint; it does not claim historical completeness or prove safety. Use a reliable RPC endpoint because this single-token check includes a filtered PumpSwap pool query and up to 30 transaction lookups. Do not run it in a tight loop against shared public RPC. A valid but incomplete evidence result may correctly remain ineligible.

The public launch endpoints read indexed records:
- `GET /v1/launches?limit=50&offset=0`
- `GET /v1/tokens/:mint`

No launch data is fabricated when the indexer is disabled or has not indexed any events.

## Stage 4: watchlists and notifications

Free authenticated accounts can save indexed tokens to a private per-user watchlist. The API stores notification preferences, Expo push tokens, and in-app notification history. Subsequent risk changes can generate deduplicated alerts. Push delivery uses the free Expo Push Service. Configure `EXPO_PUBLIC_EAS_PROJECT_ID` in the mobile app's environment and use an EAS development or production build for remote push. Expo ticket acceptance is recorded as `submitted`, not as proof the device displayed the alert. Apply migration 005 to existing databases before using these endpoints.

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
