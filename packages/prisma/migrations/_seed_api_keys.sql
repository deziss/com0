-- API key lifecycle: creation, hashed storage, rotation, revocation.
-- Keys are stored hashed (argon2/sha256 prefix); the raw secret is only
-- returned to the caller once at creation time. The `key_prefix` column
-- (first 8 chars of the raw key, e.g. "com0_sk_") lets the UI display
-- which key was used on a request without storing the secret.

CREATE TABLE IF NOT EXISTS api_keys (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID,                     -- NULL = tenant-wide key
  name            VARCHAR(120)  NOT NULL,
  key_prefix      VARCHAR(20)   NOT NULL,   -- e.g. "com0_sk_abc12345"
  key_hash        VARCHAR(255)  NOT NULL,   -- argon2id hash of raw key
  scopes          TEXT[]        NOT NULL DEFAULT '{}',
  ip_allowlist    INET[],                   -- NULL = any IP
  rate_limit_rps  INT,                      -- NULL = inherit project limit
  expires_at      TIMESTAMPTZ,
  last_used_at    TIMESTAMPTZ,
  last_used_ip    INET,
  revoked         BOOLEAN       NOT NULL DEFAULT FALSE,
  revoked_at      TIMESTAMPTZ,
  revoked_by      VARCHAR(60),
  created_by      VARCHAR(60),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_keys_tenant_active_idx ON api_keys (tenant_id) WHERE NOT revoked;
CREATE INDEX IF NOT EXISTS api_keys_tenant_project_active_idx ON api_keys (tenant_id, project_id) WHERE NOT revoked;
-- Hash lookup on every request (hot path — single index scan)
CREATE INDEX IF NOT EXISTS api_keys_hash_active_idx ON api_keys (key_hash) WHERE NOT revoked;
-- Expired key sweep
CREATE INDEX IF NOT EXISTS api_keys_expiry_active_idx ON api_keys (expires_at) WHERE expires_at IS NOT NULL AND NOT revoked;

-- ------------------------------------------------------------------ --
-- Rotation log: who rotated, old prefix preserved for audit.

CREATE TABLE IF NOT EXISTS api_key_rotations (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  old_key_id      UUID        NOT NULL,
  new_key_id      UUID        NOT NULL,
  tenant_id       UUID        NOT NULL,
  rotated_by      VARCHAR(60),
  reason          VARCHAR(280),
  rotated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_key_rotations_tenant_rotated_idx ON api_key_rotations (tenant_id, rotated_at DESC);
CREATE INDEX IF NOT EXISTS api_key_rotations_old_key_idx ON api_key_rotations (old_key_id);
