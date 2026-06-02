-- Unified sender identity lifecycle.
--
-- A SenderIdentity is any address or number a tenant uses to send from:
--   SMS/voice: long-code phone number, short code, toll-free number
--   Email:     from-address + domain (DKIM/SPF verified)
--   WhatsApp:  WABA phone number ID
--   RCS:       verified agent
--   Push:      FCM sender ID / APNs topic (lighter)
--   Social:    Instagram account, Telegram bot handle
--
-- A single lifecycle tracks the identity from registration through
-- verification, active use, suspension, and retirement. Every status
-- transition is appended to sender_identity_events so ops can see the
-- exact history ("number retired by admin on 2026-03-01 reason: porting out").
--
-- Verification details (OTP confirmations, domain DNS checks, WABA
-- approvals) land in sender_identity_verifications.

CREATE TABLE IF NOT EXISTS sender_identities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    -- 'SMS_LONG_CODE' | 'SMS_SHORT_CODE' | 'SMS_TOLL_FREE' | 'SMS_SENDER_ID'
    -- | 'EMAIL_ADDRESS' | 'WHATSAPP_NUMBER' | 'RCS_AGENT'
    -- | 'PUSH_FCM' | 'PUSH_APNS' | 'SOCIAL_INSTAGRAM' | 'SOCIAL_TELEGRAM'
    kind            TEXT NOT NULL,
    -- Human-readable display name shown in the dashboard.
    display_name    TEXT NOT NULL,
    -- The actual address/number/ID in canonical form.
    address         TEXT NOT NULL,
    -- Provider that manages this identity ('twilio','meta','sendgrid', etc.)
    provider        TEXT,
    -- Provider-side ID (Twilio SID, Meta phone number ID, etc.)
    provider_id     TEXT,
    -- Status lifecycle.
    -- 'PENDING' → 'VERIFYING' → 'ACTIVE' → 'SUSPENDED' → 'RETIRED'
    --           → 'REJECTED' (verification failed)
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN
            ('PENDING','VERIFYING','VERIFIED','ACTIVE','SUSPENDED','FAILED','RETIRED','REJECTED')),
    -- Optional capabilities list ('SMS','MMS','VOICE','WHATSAPP', etc.)
    capabilities    TEXT[] NOT NULL DEFAULT '{}',
    -- Country where the identity is registered (ISO-3166-1 alpha-2).
    country_code    TEXT,
    -- Whether this is the default sender for a given channel in the project.
    is_default      BOOLEAN NOT NULL DEFAULT FALSE,
    -- Channel-specific config (JSONB for flexibility per kind).
    config_json     JSONB NOT NULL DEFAULT '{}',
    lifecycle_json  JSONB NOT NULL DEFAULT '{}',
    -- Warm-up state for email IPs / shared pools.
    warmup_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    warmup_day      INTEGER NOT NULL DEFAULT 0,
    notes           TEXT,
    verified_at     TIMESTAMPTZ,
    retired_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identities_tenant_kind_idx
    ON sender_identities (tenant_id, project_id, kind, status);
CREATE INDEX IF NOT EXISTS sender_identities_address_idx
    ON sender_identities (address, kind);

-- Immutable status-change log.
CREATE TABLE IF NOT EXISTS sender_identity_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_id     UUID NOT NULL REFERENCES sender_identities(id) ON DELETE CASCADE,
    from_status     TEXT,
    to_status       TEXT NOT NULL,
    reason          TEXT,
    actor_id        UUID,
    actor_kind      TEXT,           -- 'tenant_member' | 'auto' | 'provider_webhook'
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identity_events_identity_idx
    ON sender_identity_events (identity_id, occurred_at DESC);

-- Per-identity verification tasks (DNS checks, OTP rounds, WABA submit).
CREATE TABLE IF NOT EXISTS sender_identity_verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_id     UUID NOT NULL REFERENCES sender_identities(id) ON DELETE CASCADE,
    -- 'DNS_SPF' | 'DNS_DKIM' | 'DNS_DMARC' | 'OTP_CALL' | 'OTP_SMS'
    -- | 'DOMAIN_OWNERSHIP' | 'WABA_SUBMIT' | 'WABA_APPROVED' | 'TCR_SUBMIT'
    check_kind      TEXT NOT NULL,
    -- 'PENDING' | 'PASSED' | 'FAILED' | 'SKIPPED'
    result          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (result IN ('PENDING','PASSED','FAILED','SKIPPED')),
    -- Raw response / DNS record found / provider response.
    detail          TEXT,
    -- How many retries remain before giving up.
    retries_left    INTEGER NOT NULL DEFAULT 3,
    next_check_at   TIMESTAMPTZ,
    checked_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identity_verifications_identity_idx
    ON sender_identity_verifications (identity_id, check_kind);
CREATE INDEX IF NOT EXISTS sender_identity_verifications_pending_idx
    ON sender_identity_verifications (next_check_at ASC)
    WHERE result = 'PENDING' AND next_check_at IS NOT NULL;
