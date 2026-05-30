-- Two-factor authentication enrollment.
--
-- `step-up-auth` issues per-action challenges; this module owns the
-- enrollment of factors themselves. Each user can register multiple
-- factors:
--   • TOTP (RFC 6238) — most common second factor.
--   • WebAuthn — phishing-resistant; passkey-class.
--   • RECOVERY_CODES — one-shot fallback if the primary factor is lost.
--
-- We persist only secret-hashes / public-key blobs; the cleartext TOTP
-- secret is returned ONCE at enrollment time so the user can scan the
-- QR code, and never persisted in plaintext.

CREATE TABLE IF NOT EXISTS two_factor_enrollments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('TOTP','WEBAUTHN','RECOVERY_CODES')),
    -- User-facing label. Multiple enrollments per user; "iPhone 16",
    -- "YubiKey-5C", etc.
    label           TEXT NOT NULL,
    -- For TOTP: SHA-256 of the secret. We don't need to recover the
    -- cleartext after enrollment — verification recomputes the time-
    -- based code from a separate Redis-cached copy.
    -- For WEBAUTHN: the credential's public key + counter blob.
    -- For RECOVERY_CODES: this row exists; codes live in
    --   two_factor_recovery_codes.
    credential_blob BYTEA,
    -- Per-credential metadata (TOTP: digits/period; WEBAUTHN: aaguid).
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    -- 'PENDING' (created, awaiting first verify) | 'ACTIVE' | 'REVOKED'.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACTIVE','REVOKED')),
    last_used_at    TIMESTAMPTZ,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    -- Once an enrollment is REVOKED we keep the row for audit but it
    -- can't be re-activated. New enrollment = new row.
    revoked_at      TIMESTAMPTZ,
    revocation_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    activated_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS two_factor_enrollments_user_idx
    ON two_factor_enrollments (user_id, state);

-- Recovery codes — one row per code. Each code burns on use.
CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id   UUID NOT NULL REFERENCES two_factor_enrollments(id) ON DELETE CASCADE,
    code_hash       TEXT NOT NULL,
    used_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS two_factor_recovery_codes_enrollment_idx
    ON two_factor_recovery_codes (enrollment_id, used_at);
