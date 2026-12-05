CREATE TABLE IF NOT EXISTS token_discoveries (
  mint TEXT PRIMARY KEY,
  token_program_id TEXT NOT NULL,
  mint_authority TEXT,
  freeze_authority TEXT,
  decimals SMALLINT NOT NULL CHECK (decimals BETWEEN 0 AND 255),
  transaction_signer TEXT,
  signature TEXT NOT NULL,
  slot BIGINT NOT NULL,
  block_time TIMESTAMPTZ,
  launch_source TEXT NOT NULL DEFAULT 'unknown'
    CHECK (launch_source IN ('pump_fun', 'unknown')),
  instruction_program_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  supply_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (supply_status IN ('unverified', 'positive', 'zero', 'unavailable')),
  tradability_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (tradability_status IN ('unverified', 'verified')),
  discovered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS token_discoveries_slot_idx
  ON token_discoveries(slot DESC);
CREATE INDEX IF NOT EXISTS token_discoveries_discovered_at_idx
  ON token_discoveries(discovered_at DESC);
CREATE INDEX IF NOT EXISTS token_discoveries_creator_idx
  ON token_discoveries(transaction_signer);
CREATE INDEX IF NOT EXISTS token_discoveries_status_idx
  ON token_discoveries(supply_status, tradability_status);
