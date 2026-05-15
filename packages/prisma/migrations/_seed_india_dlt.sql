-- India DLT (Distributed Ledger Technology) registration — TRAI mandate
-- for A2P SMS to Indian numbers. Conceptually parallel to US 10DLC but
-- with a separate registry and stricter template-per-message rule.
--
-- Three tables mirror TRAI's hierarchy:
--   india_dlt_entities    — registered Principal Entity (the brand), one
--                           per operator. Comes with a PE-ID like '1101...'.
--   india_dlt_headers     — sender-ids (6-char alphanumeric for promo,
--                           10-digit numeric for transactional/OTP) — TRAI
--                           calls these "Header" registrations.
--   india_dlt_templates   — every individual message body. Each message
--                           must reference the template_id at send time;
--                           operators (Jio, Airtel, VI, BSNL) filter
--                           non-matching traffic at the SMSC.
--
-- Polling: an entity sits PENDING for ~3-5 days on TRAI, then VERIFIED.
-- Templates and headers are typically faster (hours) once the entity is
-- VERIFIED. The poller advances state by querying each operator's portal
-- (we integrate with PingConnect, JIO operator portal API).
--
-- Per-operator scrub status: every operator independently scrubs traffic
-- against their own registered template+header. We record per-operator
-- status so the dispatcher can refuse to fan out to operators that
-- haven't accepted the template yet.

CREATE TABLE IF NOT EXISTS india_dlt_entities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Principal Entity id assigned by TRAI (11-digit number, prefix '1101').
    pe_id           TEXT UNIQUE,
    legal_name      TEXT NOT NULL,
    -- Indian tax id (GSTIN or PAN) — required for entity verification.
    pan             TEXT,
    gstin           TEXT,
    -- 'LLC'|'PARTNERSHIP'|'PROPRIETORSHIP'|'GOVERNMENT'|'PUBLIC_LTD'|'OTHER'
    entity_type     TEXT NOT NULL CHECK (entity_type IN
        ('LLC','PARTNERSHIP','PROPRIETORSHIP','GOVERNMENT','PUBLIC_LTD','OTHER')),
    contact_email   TEXT NOT NULL,
    contact_phone   TEXT,
    -- 'PENDING' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED' | 'BLACKLISTED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','VERIFIED','REJECTED','SUSPENDED','BLACKLISTED')),
    -- Which operator-portal API we registered through (one of: 'jio',
    -- 'airtel','vi','bsnl','vodafone','pingconnect'). Affects polling URL.
    registrar       TEXT,
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    verified_at     TIMESTAMPTZ,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS india_dlt_entities_tenant_idx
    ON india_dlt_entities (tenant_id, status);

CREATE TABLE IF NOT EXISTS india_dlt_headers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_id       UUID NOT NULL REFERENCES india_dlt_entities(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    header          TEXT NOT NULL,           -- 'COM0AI', '142010500003' etc.
    -- 'PROMO' | 'TRANS' (transactional) | 'OTP' | 'SERV' (service)
    header_type     TEXT NOT NULL CHECK (header_type IN
        ('PROMO','TRANS','OTP','SERV')),
    -- TRAI-assigned id (separate from the human-readable header).
    dlt_header_id   TEXT UNIQUE,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','SUSPENDED')),
    -- Per-operator approval state (JSONB: {'jio':'APPROVED','airtel':'PENDING'}).
    operator_status JSONB NOT NULL DEFAULT '{}',
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (entity_id, header)
);
CREATE INDEX IF NOT EXISTS india_dlt_headers_entity_idx
    ON india_dlt_headers (entity_id, status);

CREATE TABLE IF NOT EXISTS india_dlt_templates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_id       UUID NOT NULL REFERENCES india_dlt_entities(id) ON DELETE CASCADE,
    header_id       UUID NOT NULL REFERENCES india_dlt_headers(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    -- Template-id assigned by TRAI (~19 digit). Required at send time.
    dlt_template_id TEXT UNIQUE,
    -- 'PROMO'|'TRANS'|'OTP'|'SERVICE_IMPLICIT'|'SERVICE_EXPLICIT'
    template_type   TEXT NOT NULL CHECK (template_type IN
        ('PROMO','TRANS','OTP','SERVICE_IMPLICIT','SERVICE_EXPLICIT')),
    -- Body with Indian variable placeholders {#var#}. Operators do exact
    -- match minus variable spans.
    body            TEXT NOT NULL,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','SUSPENDED')),
    operator_status JSONB NOT NULL DEFAULT '{}',
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (header_id, body)
);
CREATE INDEX IF NOT EXISTS india_dlt_templates_header_idx
    ON india_dlt_templates (header_id, status);
CREATE INDEX IF NOT EXISTS india_dlt_templates_poll_idx
    ON india_dlt_templates (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','APPROVED');
