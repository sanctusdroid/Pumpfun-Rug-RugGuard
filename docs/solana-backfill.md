# Solana historical gap recovery

RugGuard's live WebSocket subscriptions are low-latency notifications, not a durable event log. Enable the optional signature backfill worker to recover recent events missed during a process restart or WebSocket outage.

## Enable

1. Apply migrations 001–009 to the database.
2. Configure the same HTTP RPC endpoint used by the live indexers.
3. Enable the Pump.fun indexer and/or Solana-wide mint discovery as required.
4. Set `SOLANA_BACKFILL_ENABLED=true`.

The worker only runs for indexers enabled in the same API process. It maintains one PostgreSQL checkpoint for Pump.fun, SPL Token, and Token-2022 program addresses. The first activation records the current head signature as a baseline; it intentionally does not crawl the entire historical lifetime of the high-volume token programs. Subsequent runs compare the current head with the durable checkpoint and fetch the intervening signatures using `getSignaturesForAddress`.

## Safety and recovery behavior

- Each source processes one bounded page per interval. Defaults are 25 signatures every 15 seconds; batch size is capped at 100 and interval at five minutes.
- Signatures are processed oldest-first within a page.
- A page cursor and target head are stored before the next page. A restart resumes the in-progress page sequence from PostgreSQL.
- Failed transactions are skipped. Transaction parsing and existing mint/launch persistence remain idempotent, so a page retried after a crash does not create duplicate records.
- A failed RPC call or handler does not advance the page cursor. The error is stored on the source checkpoint and retried on a later interval.
- Live WebSocket ingestion continues independently. A live event may overlap with a backfill page; the existing database uniqueness constraints deduplicate it.
- Backfill is opt-in and uses the same per-endpoint RPC pacing/retry queue as evidence collection.

## Important limits

This is bounded recovery, not a proof of complete chain history. RPC providers can prune or limit historical transaction availability; a missing signature page cannot prove that no transactions were missed. Recovery depth therefore depends on the provider's retained history and rate limits. For sustained Solana-wide token-program recovery, use an RPC endpoint with suitable historical data access and quotas.

The worker is intended to run on one API replica. Its in-process overlap guard does not coordinate multiple replicas. Do not enable it on several replicas until distributed checkpoint claiming/leases are added. The first baseline intentionally avoids unbounded initial backfill; this feature recovers gaps after it has established a checkpoint. It does not retroactively reconstruct all activity before first activation.

Recovered events pass through the same launch/mint parsing and evidence collection as live events. A mint initialization alone is not a launch, pool verification is not executable tradability, and no token is promoted into the qualified 70–99 feed without the existing evidence and risk gates.
