# Live Solana backfill smoke test

The manually triggered **Live Solana backfill smoke test** exercises the real signature-pagination and transaction-fetch path against Solana mainnet RPC while writing only to an ephemeral PostgreSQL service created for the GitHub Actions job.

## Run it

1. Open **Actions → Live Solana backfill smoke test**.
2. Select **Run workflow**.
3. Keep the default Pump.fun program address, or supply another Solana program address with recent signature activity.
4. Review the job result and download the `live-solana-backfill-validation` artifact.

Configure these repository Actions secrets for QuickNode:

- `SOLANA_RPC_HTTP_URL`: the QuickNode **Base URL** only, for example `https://your-endpoint.solana-mainnet.quiknode.pro/`.
- `SOLANA_RPC_AUTH_TOKEN`: the separate QuickNode **Auth Token**. The client sends it in the `x-token` HTTP header.

QuickNode also supports appending the token to the URL path, but this project uses the header method. Do not commit or print the token. If `SOLANA_RPC_HTTP_URL` is configured without an auth-token secret, the workflow will use the endpoint without authentication and may receive HTTP 401. If no URL secret is configured, the workflow falls back to Solana's public mainnet RPC, which may rate-limit or prune historical transaction data. A provider with reliable `getSignaturesForAddress` and `getTransaction` support is recommended.

## What it verifies

- Reads recent signatures from the selected mainnet program address.
- Seeds a checkpoint in the job's isolated PostgreSQL database, behind the current head.
- Runs one bounded page of the actual `SolanaSignatureBackfill` worker.
- Stops that worker and constructs a new worker instance.
- Verifies the new instance resumes from the persisted checkpoint, fetches real transactions, advances the checkpoint, and reaches `caught_up`.

The smoke runner rejects database URLs whose hostname is not local or the workflow's PostgreSQL service. It does not connect to the application's production database, enable the production backfill worker, submit transactions, sign, or write to Solana.

## Interpreting failures

A failure can indicate RPC rate limiting, unavailable historical transaction data, an address with insufficient recent signatures, or a worker/checkpoint regression. Retry with a configured RPC provider that supports historical signature and transaction reads before treating a transient provider failure as a code defect.

A passing run demonstrates recovery for the sampled address and provider window. It does not prove complete historical coverage, multi-replica safety, or recovery beyond the provider's retention window.
