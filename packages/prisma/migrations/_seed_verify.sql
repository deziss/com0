-- Verify API — OTP / magic-link / TOTP storage.
--
-- One row per verification attempt. The code is stored as a salted hash
-- (never plaintext) so a stolen DB dump can't replay codes. Magic links
-- and OTPs share a row; only the `kind` column differs. TOTP secrets
-- are kept in their own row class with `code_hash` populated by the
-- enrollment seed.
--
-- TTL is enforced in code (the API rejects expired rows) and by the
-- background sweeper that drops anything past `expires_at + 24h` so
-- the table doesn't grow forever.

CREATE TABLE IF NOT EXISTS verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('OTP_SMS','OTP_EMAIL','OTP_VOICE','MAGIC_LINK','TOTP')),
    channel         TEXT,                                        -- EMAIL | SMS | VOICE — null for TOTP
    identifier      TEXT NOT NULL,                               -- recipient: phone, email, or user-id (TOTP)
    code_hash       TEXT NOT NULL,                               -- HMAC-SHA256(code) under tenant DEK kid
    code_salt       TEXT NOT NULL,
    secret_kid      TEXT,                                        -- key id used for TOTP secret encryption
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','EXPIRED','FAILED')),
    attempts        INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5,
    expires_at      TIMESTAMPTZ NOT NULL,
    verified_at     TIMESTAMPTZ,
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS verifications_project_identifier_idx
    ON verifications (project_id, identifier, status, created_at DESC);
CREATE INDEX IF NOT EXISTS verifications_expires_idx
    ON verifications (expires_at)
    WHERE status = 'PENDING';

-- TOTP enrollments — long-lived, distinct from the per-attempt rows above.
CREATE TABLE IF NOT EXISTS verify_totp_enrollments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_identifier TEXT NOT NULL,
    secret_cipher   TEXT NOT NULL,                               -- AES-256-GCM(secret) under tenant DEK
    secret_iv       TEXT NOT NULL,
    secret_tag      TEXT NOT NULL,
    secret_kid      TEXT NOT NULL,
    issuer          TEXT NOT NULL DEFAULT 'Com0',
    label           TEXT NOT NULL,
    confirmed_at    TIMESTAMPTZ,
    revoked_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, user_identifier)
);

CREATE INDEX IF NOT EXISTS verify_totp_project_idx
    ON verify_totp_enrollments (project_id, user_identifier)
    WHERE revoked_at IS NULL;
