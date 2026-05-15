-- Multi-step verification flows.
--
-- A "step-up flow" is a session that requires N independent factors to
-- complete before authorizing a sensitive action — wire transfers,
-- changing payout details, exporting PHI, etc.
--
-- Why a separate flow vs just calling /verify N times: ordering +
-- expiry need to be tracked together. If the SMS factor passes but
-- the TOTP one fails twice, we want to reject the whole flow, not
-- silently keep the SMS pass while the customer retries TOTP.

CREATE TABLE IF NOT EXISTS step_up_flows (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The action this flow is authorizing. Audit-loggable string.
    purpose         TEXT NOT NULL,
    -- The contact / user the flow is for.
    subject_id      TEXT NOT NULL,
    -- Factor list (ordered) — array of strings:
    --   "OTP_SMS:<identifier>", "OTP_EMAIL:<identifier>", "TOTP:<userIdentifier>", "MAGIC_LINK:<email>"
    factors_required TEXT[] NOT NULL,
    factors_completed TEXT[] NOT NULL DEFAULT '{}',
    factors_failed   TEXT[] NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING','APPROVED','REJECTED','EXPIRED')),
    -- TTL — the whole flow must complete within `expires_at`.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Caller-supplied callback URL fired with the final verdict.
    callback_url    TEXT,
    callback_secret TEXT,                                 -- HMAC for the callback
    -- Free-form metadata the caller passed in (e.g., "transferAmount: 50000").
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS step_up_flows_project_status_idx
    ON step_up_flows (project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS step_up_flows_expiring_idx
    ON step_up_flows (expires_at)
    WHERE status = 'PENDING';
