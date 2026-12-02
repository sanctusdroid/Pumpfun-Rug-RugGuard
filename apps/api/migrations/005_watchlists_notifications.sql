CREATE TABLE IF NOT EXISTS user_watchlist (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mint TEXT NOT NULL REFERENCES launches(mint) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, mint)
);
CREATE INDEX IF NOT EXISTS user_watchlist_mint_idx ON user_watchlist(mint);
CREATE TABLE IF NOT EXISTS notification_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  score_changes BOOLEAN NOT NULL DEFAULT TRUE,
  eligibility_lost BOOLEAN NOT NULL DEFAULT TRUE,
  critical_risks BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS push_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expo_push_token TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices(user_id);
CREATE TABLE IF NOT EXISTS notification_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mint TEXT NOT NULL REFERENCES launches(mint) ON DELETE CASCADE,
  event_key CHAR(64) NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('risk_update', 'eligibility_lost', 'critical_risk')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'queued'
    CHECK (delivery_status IN ('queued', 'submitted', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  UNIQUE (user_id, mint, event_key)
);
CREATE INDEX IF NOT EXISTS notification_events_user_created_idx
  ON notification_events(user_id, created_at DESC);
