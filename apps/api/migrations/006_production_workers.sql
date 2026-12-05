ALTER TABLE notification_events
  ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE INDEX IF NOT EXISTS notification_events_retry_idx
  ON notification_events(next_attempt_at, created_at)
  WHERE delivery_status = 'queued';

CREATE TABLE IF NOT EXISTS worker_checkpoints (
  worker_name TEXT PRIMARY KEY,
  checkpoint JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
