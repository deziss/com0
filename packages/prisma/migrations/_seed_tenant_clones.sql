-- Tenant clones (production → staging with PII redaction).
--
-- Engineering teams routinely want a working copy of production data
-- in staging — without ever shipping a real customer's email/phone
-- into a non-prod environment. This table tracks each clone request:
-- what was sourced, what was redacted, and where the destination
-- lives.
--
-- The actual copy runs on a separate worker that:
--   1. Snapshots the source tenant's tables (Postgres COPY).
--   2. Replaces every PII column with deterministic stand-ins
--      (redactEmail("alice@example.com") → "user-3a7b@example.test").
--   3. Restores into the destination tenant id.
--
-- Determinism matters because devs need to re-find the same fake
-- contact across a re-clone. We use HMAC(tenantSourceId || real_pii)
-- as the seed.

CREATE TABLE IF NOT EXISTS tenant_clones (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    destination_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    requested_by    UUID NOT NULL,
    -- What gets copied. "FULL" includes everything except secrets;
    -- "MESSAGES_ONLY" copies messages + conversations for replay tests.
    scope           TEXT NOT NULL DEFAULT 'FULL'
                    CHECK (scope IN ('FULL','MESSAGES_ONLY','CONFIG_ONLY')),
    -- Redaction profile. STRICT replaces every PII field; LIGHT keeps
    -- non-identifying fields (timestamps, IDs) in the clear.
    redaction       TEXT NOT NULL DEFAULT 'STRICT'
                    CHECK (redaction IN ('STRICT','LIGHT')),
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED')),
    -- Copied + redacted row counts per table, for the dashboard view.
    summary_json    JSONB,
    error_message   TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- Source tenants commonly want a kill-switch in case the dest
    -- environment was compromised; the source can revoke any future
    -- access to this clone.
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID
);

CREATE INDEX IF NOT EXISTS tenant_clones_source_idx
    ON tenant_clones (source_tenant_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS tenant_clones_running_idx
    ON tenant_clones (status, queued_at)
    WHERE status IN ('QUEUED','RUNNING');
