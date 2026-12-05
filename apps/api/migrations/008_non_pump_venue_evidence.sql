ALTER TABLE token_discoveries
  DROP CONSTRAINT IF EXISTS token_discoveries_launch_source_check;
ALTER TABLE token_discoveries
  ADD CONSTRAINT token_discoveries_launch_source_check
  CHECK (launch_source IN ('pump_fun', 'raydium_launchlab', 'meteora_dbc', 'moonshot', 'unknown'));

ALTER TABLE token_discoveries
  ADD COLUMN IF NOT EXISTS pool_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (pool_status IN ('unverified', 'verified')),
  ADD COLUMN IF NOT EXISTS liquidity_venue TEXT,
  ADD COLUMN IF NOT EXISTS pool_address TEXT,
  ADD COLUMN IF NOT EXISTS quote_mint TEXT,
  ADD COLUMN IF NOT EXISTS base_reserve NUMERIC(40, 0),
  ADD COLUMN IF NOT EXISTS quote_reserve NUMERIC(40, 0),
  ADD COLUMN IF NOT EXISTS pool_checked_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS token_discoveries_pool_status_idx
  ON token_discoveries(pool_status, discovered_at DESC);
