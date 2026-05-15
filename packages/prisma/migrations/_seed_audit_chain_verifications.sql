-- Audit chain verification ledger.
--
-- Each verification run creates a row here. Auditors love this table —
-- it's the proof that the chain has been *checked*, not just hashed.
-- A row stuck in RUNNING for hours means the cron worker died; a
-- BROKEN row means tampering and is a P1 incident.

CREATE TABLE IF NOT EXISTS audit_chain_verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','PASSED','BROKEN','ERRORED')),
    rows_checked    INT NOT NULL DEFAULT 0,
    first_break_row_id UUID,
    first_break_reason TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS audit_chain_verifications_tenant_idx
    ON audit_chain_verifications (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS audit_chain_verifications_recent_broken_idx
    ON audit_chain_verifications (status, started_at DESC)
    WHERE status = 'BROKEN';
