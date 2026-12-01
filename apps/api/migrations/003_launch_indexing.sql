CREATE TABLE IF NOT EXISTS launches (
  mint TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL,
  uri TEXT NOT NULL,
  bonding_curve TEXT NOT NULL,
  user_address TEXT NOT NULL,
  creator TEXT NOT NULL,
  signature TEXT NOT NULL,
  slot BIGINT NOT NULL,
  block_time TIMESTAMPTZ,
  event_timestamp BIGINT NOT NULL,
  source_commitment TEXT NOT NULL DEFAULT 'confirmed',
  virtual_token_reserves NUMERIC(30, 0) NOT NULL,
  virtual_sol_reserves NUMERIC(30, 0) NOT NULL,
  real_token_reserves NUMERIC(30, 0) NOT NULL,
  token_total_supply NUMERIC(30, 0) NOT NULL,
  event_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  indexed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS launches_indexed_at_idx ON launches(indexed_at DESC);
CREATE INDEX IF NOT EXISTS launches_creator_idx ON launches(creator);
CREATE INDEX IF NOT EXISTS launches_slot_idx ON launches(slot DESC);
CREATE INDEX IF NOT EXISTS launches_signature_idx ON launches(signature);
