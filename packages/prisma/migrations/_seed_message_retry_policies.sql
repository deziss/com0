-- Message retry policies and DLQ management.
--
-- The Go dispatchers follow a simple hardcoded retry schedule today. This
-- module lets operators define per-tenant / per-channel retry policies so
-- product teams can customise retries without a code deploy:
--   • max_attempts, initial_delay_ms, backoff_multiplier, max_delay_ms
--   • Which canonical error codes are retryable (inherits from
--     provider_error_codes table; can override here)
--   • DLQ TTL: how long a failed message sits in the DLQ before auto-discard
--
-- DLQ entries land here when a message exhausts all retries. The dashboard
-- surfaces them for manual retry or discard. Retry attempts are logged for
-- audit (TCPA/GDPR: "we tried to send X times before stopping").

CREATE TABLE IF NOT EXISTS message_retry_policies (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    -- NULL = applies to all projects in tenant.
    project_id          UUID,
    -- Channel this policy applies to ('sms','email','whatsapp', etc.)
    -- NULL = applies to all channels.
    channel             TEXT,
    name                TEXT NOT NULL,
    -- Maximum delivery attempts (including the initial send).
    max_attempts        INTEGER NOT NULL DEFAULT 3
        CHECK (max_attempts BETWEEN 1 AND 20),
    -- Delay before first retry (ms).
    initial_delay_ms    INTEGER NOT NULL DEFAULT 60000,   -- 1 min
    -- Exponential backoff multiplier (1.0 = constant interval).
    backoff_multiplier  NUMERIC(4,2) NOT NULL DEFAULT 2.0,
    -- Cap on delay between retries (ms).
    max_delay_ms        INTEGER NOT NULL DEFAULT 3600000, -- 1 hour
    -- Add random jitter ±jitter_pct % to delay.
    jitter_pct          INTEGER NOT NULL DEFAULT 20
        CHECK (jitter_pct BETWEEN 0 AND 100),
    -- Canonical error codes considered retryable for this policy.
    -- NULL = use provider_error_codes.retryable flag directly.
    retryable_codes     TEXT[],
    -- How long a DLQ entry lives before auto-discard (seconds).
    dlq_ttl_seconds     INTEGER NOT NULL DEFAULT 604800, -- 7 days
    enabled             BOOLEAN NOT NULL DEFAULT TRUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_retry_policies_tenant_idx
    ON message_retry_policies (tenant_id, channel, enabled);

-- DLQ entries: messages that exhausted all retry attempts.
CREATE TABLE IF NOT EXISTS message_dlq_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Original message ID from the messages table.
    message_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    provider        TEXT,
    -- Last error from the provider.
    last_error_code TEXT,
    last_error_msg  TEXT,
    canonical_code  TEXT,           -- from provider_error_codes normalization
    -- Number of delivery attempts made before giving up.
    attempts        INTEGER NOT NULL DEFAULT 0,
    -- 'PENDING_REVIEW' | 'RETRIED' | 'DISCARDED' | 'AUTO_DISCARDED'
    status          TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN
            ('PENDING_REVIEW','RETRIED','DISCARDED','AUTO_DISCARDED')),
    -- Original message payload snapshot (for re-send without re-fetching).
    payload_snapshot JSONB NOT NULL DEFAULT '{}',
    entered_dlq_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ,
    resolved_at     TIMESTAMPTZ,
    resolved_by     UUID,
    resolve_note    TEXT
);
CREATE INDEX IF NOT EXISTS message_dlq_entries_tenant_status_idx
    ON message_dlq_entries (tenant_id, status, entered_dlq_at DESC);
CREATE INDEX IF NOT EXISTS message_dlq_entries_expiry_idx
    ON message_dlq_entries (expires_at)
    WHERE status = 'PENDING_REVIEW';

-- Retry attempt log: one row per delivery attempt for audit.
CREATE TABLE IF NOT EXISTS message_retry_attempts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id      UUID NOT NULL,
    attempt_num     INTEGER NOT NULL,
    provider        TEXT,
    -- 'SUCCESS' | 'FAILED' | 'SKIPPED'
    outcome         TEXT NOT NULL CHECK (outcome IN ('SUCCESS','FAILED','SKIPPED')),
    error_code      TEXT,
    error_message   TEXT,
    duration_ms     INTEGER,
    attempted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_retry_attempts_message_idx
    ON message_retry_attempts (message_id, attempt_num);
