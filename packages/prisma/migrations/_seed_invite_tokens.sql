-- invite_tokens — small lookup table for the team-invite claim flow.
-- Idempotent: safe to run during dev resets.

CREATE TABLE IF NOT EXISTS invite_tokens (
  token_hash  TEXT      PRIMARY KEY,
  tenant_id   UUID      NOT NULL,
  user_id     UUID      NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invite_tokens_member_unique UNIQUE (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS invite_tokens_user_idx ON invite_tokens (user_id);
CREATE INDEX IF NOT EXISTS invite_tokens_expires_idx ON invite_tokens (expires_at);
