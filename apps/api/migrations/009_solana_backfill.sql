CREATE TABLE IF NOT EXISTS solana_backfill_checkpoints (
  source TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  last_signature TEXT,
  last_slot BIGINT,
  target_signature TEXT,
  target_slot BIGINT,
  before_signature TEXT,
  status TEXT NOT NULL DEFAULT 'uninitialized'
    CHECK (status IN ('uninitialized', 'caught_up', 'running', 'error')),
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((target_signature IS NULL) = (target_slot IS NULL))
);

CREATE INDEX IF NOT EXISTS solana_backfill_status_idx
  ON solana_backfill_checkpoints(status, updated_at);
