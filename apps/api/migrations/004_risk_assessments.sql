CREATE TABLE IF NOT EXISTS risk_assessments (
  id BIGSERIAL PRIMARY KEY,
  mint TEXT NOT NULL REFERENCES launches(mint) ON DELETE CASCADE,
  scoring_version TEXT NOT NULL,
  score SMALLINT,
  eligible BOOLEAN NOT NULL DEFAULT FALSE,
  confidence TEXT NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
  coverage_pct SMALLINT NOT NULL CHECK (coverage_pct BETWEEN 0 AND 100),
  features JSONB NOT NULL,
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  blockers JSONB NOT NULL DEFAULT '[]'::jsonb,
  assessed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (mint, scoring_version)
);

CREATE INDEX IF NOT EXISTS risk_assessments_discovery_idx
  ON risk_assessments (eligible, score DESC, assessed_at DESC);
CREATE INDEX IF NOT EXISTS risk_assessments_mint_idx
  ON risk_assessments (mint, assessed_at DESC);
