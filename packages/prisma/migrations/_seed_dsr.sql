-- Data subject rights (DSR) request log.
--
-- Every export / delete / rectify request a tenant fields gets a row
-- here. The row tracks status (PENDING → IN_PROGRESS → COMPLETED |
-- REJECTED) and the URL the operator can hand back to the requester for
-- the export bundle. Auditors love this table; it's the proof we ran
-- the request inside the regulatory deadline (30 days under GDPR).
--
-- We deliberately keep DSR rows even after fulfilment for the audit
-- window. The PII the row references is purged from the underlying
-- tables; the DSR row itself only references identifiers + timestamps.

CREATE TABLE IF NOT EXISTS dsr_requests (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('EXPORT','DELETE','RECTIFY','RESTRICT','OBJECT')),
    subject_id      TEXT NOT NULL,                       -- email / phone / external id
    subject_kind    TEXT NOT NULL CHECK (subject_kind IN ('EMAIL','PHONE','EXTERNAL_ID')),
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','COMPLETED','REJECTED')),
    requested_by    UUID,                                -- the operator that filed the request
    rejection_reason TEXT,
    bundle_url      TEXT,                                -- export bundle (S3 signed url) when status = COMPLETED
    summary_json    JSONB,                               -- counts of rows touched per table
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS dsr_requests_tenant_status_idx
    ON dsr_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS dsr_requests_subject_idx
    ON dsr_requests (tenant_id, subject_id);
