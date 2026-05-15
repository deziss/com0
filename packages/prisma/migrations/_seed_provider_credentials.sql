-- Per-tenant provider account credentials.
--
-- Customers wire their own carrier accounts (Twilio sub-account,
-- SendGrid API key, Meta Business token, etc.) so we can route their
-- traffic on accounts they control. The credentials are sensitive — we
-- wrap them under the tenant DEK using the same envelope-encryption
-- pattern as the rest of the platform (see services/secrets).
--
-- Two columns hold the cipher: `creds_cipher` carries the JSON blob
-- (provider-specific shape) the dispatcher needs at send time;
-- `creds_iv` and `creds_tag` are the GCM nonce + auth tag.

CREATE TABLE IF NOT EXISTS provider_credentials (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- "twilio", "sendgrid", "meta-whatsapp", "telnyx", etc.
    provider        TEXT NOT NULL,
    -- Friendly display name; multiple credentials per (project, provider)
    -- are allowed for sub-account fan-out.
    name            TEXT NOT NULL,
    -- AES-256-GCM ciphertext + IV + tag, wrapped under the tenant DEK.
    creds_cipher    TEXT NOT NULL,
    creds_iv        TEXT NOT NULL,
    creds_tag       TEXT NOT NULL,
    creds_kid       TEXT NOT NULL,
    -- Operator-visible metadata (account SID prefix, region, etc) — never
    -- contains secrets. Useful for the dashboard table.
    metadata_json   JSONB,
    -- Health from the dispatcher's last call.
    last_used_at    TIMESTAMPTZ,
    last_status     TEXT CHECK (last_status IS NULL OR last_status IN ('OK','AUTH_FAILED','RATE_LIMITED','UNREACHABLE')),
    last_error      TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS provider_credentials_project_idx
    ON provider_credentials (project_id, provider, enabled);
CREATE UNIQUE INDEX IF NOT EXISTS provider_credentials_unique_name_idx
    ON provider_credentials (project_id, provider, name);
