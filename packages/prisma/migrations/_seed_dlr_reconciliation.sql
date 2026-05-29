-- Delivery Receipt (DLR) reconciliation.
--
-- For every outbound SMS/WhatsApp/email/voice send, the provider eventually
-- delivers a status update — delivered, failed, expired. In an ideal world
-- every DLR arrives on the inbound webhook within seconds. In practice
-- providers drop them, fall behind, or send malformed ones; we end up with
-- messages stuck in DISPATCHING/SENT forever and silently incorrect
-- deliverability metrics.
--
-- This table records per-message expectations + actuals: when we expect
-- a final DLR by, what state we eventually land on, and (when nothing
-- arrives) the reconciliation worker's polled fallback result. The
-- worker chases provider GET-status endpoints for any expectation older
-- than a configurable timeout.

CREATE TABLE IF NOT EXISTS dlr_expectations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID NOT NULL,
    channel         TEXT NOT NULL,                       -- 'SMS','EMAIL','WHATSAPP','VOICE'
    provider        TEXT NOT NULL,                       -- 'TWILIO','SENDGRID','MESSAGEBIRD',...
    -- Provider-side message id we need to GET status for.
    provider_message_id TEXT NOT NULL,
    -- When we expect a final-state DLR by. Computed from channel-specific
    -- norms (SMS: 60 min, email: 24h, voice: 30 min, WhatsApp: 60 min).
    expected_by     TIMESTAMPTZ NOT NULL,
    -- 'WAITING' (no DLR yet) | 'RECONCILED' (DLR arrived or poll resolved)
    -- | 'GAVE_UP' (timeout reached, marked as UNKNOWN).
    state           TEXT NOT NULL DEFAULT 'WAITING'
        CHECK (state IN ('WAITING','RECONCILED','GAVE_UP')),
    -- Final status once known. Mirrors message-status enum.
    final_status    TEXT,
    -- How we resolved it: 'WEBHOOK' (DLR arrived as expected), 'POLLED'
    -- (worker called provider GET), 'TIMEOUT' (we gave up).
    resolution_mode TEXT,
    -- Track poll attempts so we don't hammer providers — exponential
    -- backoff between attempts.
    poll_attempts   INTEGER NOT NULL DEFAULT 0,
    last_polled_at  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    reconciled_at   TIMESTAMPTZ,
    UNIQUE (provider, provider_message_id)
);

-- Worker scan: oldest unreconciled rows past their expected_by, with
-- backoff between polls.
CREATE INDEX IF NOT EXISTS dlr_expectations_due_idx
    ON dlr_expectations (expected_by)
    WHERE state = 'WAITING';
CREATE INDEX IF NOT EXISTS dlr_expectations_tenant_idx
    ON dlr_expectations (tenant_id, created_at DESC);
