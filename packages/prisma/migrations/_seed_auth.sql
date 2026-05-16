-- Auth session management.
-- The users table is declared in _seed_team.sql; this file extends it
-- with authentication-specific columns and creates the session and
-- password-reset tables.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash          TEXT,
  ADD COLUMN IF NOT EXISTS failed_login_attempts  SMALLINT    NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until           TIMESTAMPTZ;

-- ------------------------------------------------------------------ --
-- Refresh tokens: issued on login/signup, rotated on every /refresh.
-- Only the SHA-256 hex hash is stored — raw token returned once.

CREATE TABLE refresh_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  VARCHAR(64) NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  ip_address  INET,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON refresh_tokens (user_id, created_at DESC);
-- Sweep: DELETE FROM refresh_tokens WHERE expires_at < now()
CREATE INDEX ON refresh_tokens (expires_at) WHERE revoked_at IS NULL;

-- ------------------------------------------------------------------ --
-- Password-reset tokens (15-minute TTL, single-use).

CREATE TABLE password_reset_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  VARCHAR(64) NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON password_reset_tokens (user_id, created_at DESC);
-- Sweep + check
CREATE INDEX ON password_reset_tokens (expires_at) WHERE used_at IS NULL;
