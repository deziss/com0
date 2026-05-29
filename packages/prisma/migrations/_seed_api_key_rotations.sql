-- API key rotation flow — scheduled handoff with dual-validity window.
--
-- A hard cut-over rotation ("delete old key, create new key") guarantees
-- downtime: any caller still holding the old key fails until they redeploy
-- with the new one. The right pattern is a *dual-validity window*: provision
-- the new key, let both old + new validate concurrently for a configurable
-- overlap (default 7 days), then automatically expire the old key.
--
-- One rotation per (api_key_id, ACTIVE-state). The api-keys table itself
-- already stores the active key; this table tracks the in-flight transition.

CREATE TABLE IF NOT EXISTS api_key_rotations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The original ApiKey row.
    old_key_id      UUID NOT NULL,
    -- The freshly provisioned key. Created in the same transaction as the
    -- rotation row so the API key model itself stays the source of truth
    -- for prefix + hash + scope.
    new_key_id      UUID NOT NULL,
    -- 'PENDING' (just created, both valid) | 'EXPIRED' (worker has revoked old)
    -- | 'CANCELLED' (operator backed out before old expired).
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','EXPIRED','CANCELLED')),
    -- Configurable overlap. Default 7 days; max 30 days enforced in service.
    expires_old_at  TIMESTAMPTZ NOT NULL,
    -- Telemetry: did the caller actually switch? We sample the old key's
    -- last_used_at when we expire; if it was used within 24h of expiry,
    -- we surface a warning in the audit log.
    old_last_used_at TIMESTAMPTZ,
    initiated_by    UUID,
    initiated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    cancelled_at    TIMESTAMPTZ,
    cancellation_reason TEXT
);

-- Only one PENDING rotation per key — operators can't stack rotations
-- on top of each other (would create a key chain we couldn't safely
-- expire).
CREATE UNIQUE INDEX IF NOT EXISTS api_key_rotations_one_pending_idx
    ON api_key_rotations (old_key_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS api_key_rotations_due_idx
    ON api_key_rotations (expires_old_at) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS api_key_rotations_tenant_idx
    ON api_key_rotations (tenant_id, initiated_at DESC);
