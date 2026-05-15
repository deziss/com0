-- Tenant-wide data exports.
--
-- A tenant export is a full snapshot of every record we hold for a
-- tenant — projects, contacts, messages, audit log, billing — packaged
-- as a tarball in S3 with a JSON manifest. Customers download these
-- for disaster-recovery proof + as part of off-boarding.
--
-- Generation runs on a worker because a 10M-message tenant takes
-- minutes to dump. The row tracks lifecycle so the dashboard can
-- render progress.

CREATE TABLE IF NOT EXISTS tenant_exports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    requested_by    UUID NOT NULL,
    -- Optional projectId scope; null = full tenant.
    project_scope   UUID,
    -- "FULL" copies every collection. "PII_ONLY" copies just contacts +
    -- messages — minimal footprint for DSR-driven exports.
    scope           TEXT NOT NULL DEFAULT 'FULL'
                    CHECK (scope IN ('FULL','PII_ONLY','BILLING_ONLY','AUDIT_ONLY')),
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','EXPIRED')),
    -- Collections present in the bundle, with row counts. Populated by
    -- the worker as each section drains.
    manifest_json   JSONB,
    -- Where the bundle landed.
    s3_bucket       TEXT,
    s3_key          TEXT,
    bytes_total     BIGINT,
    sha256          TEXT,
    -- Bundles auto-expire after 7 days for safety; the worker removes
    -- the underlying S3 object on expiry.
    expires_at      TIMESTAMPTZ,
    error_message   TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tenant_exports_tenant_idx
    ON tenant_exports (tenant_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS tenant_exports_active_idx
    ON tenant_exports (status, queued_at)
    WHERE status IN ('QUEUED','RUNNING');
