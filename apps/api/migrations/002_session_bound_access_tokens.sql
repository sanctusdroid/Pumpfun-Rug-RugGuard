-- Bind each access token to the refresh session that issued it.
-- Revoking or rotating that session immediately invalidates its access tokens.
ALTER TABLE auth_sessions
  ADD COLUMN IF NOT EXISTS session_id UUID NOT NULL DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX IF NOT EXISTS auth_sessions_session_id_idx
  ON auth_sessions(session_id);
