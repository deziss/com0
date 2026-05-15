-- Number porting — port-in (move a number TO us) and port-out (let
-- a customer take their number to another provider).
--
-- Port-in (the lucrative direction): customer authorizes us to take over
-- their existing number. We submit an LOA (Letter of Authorization) + a
-- recent bill to our upstream provider (Twilio, Bandwidth, Telnyx). They
-- coordinate with the losing carrier, get FOC (Firm Order Commitment),
-- and on the FOC date the number physically moves. Typical timeline:
-- 5–10 business days for US, 15+ for international.
--
-- Port-out (regulatorily mandatory): we MUST honor port-out requests; the
-- FCC requires this. A losing carrier (us) cannot reject for "non-payment"
-- as of 2018. We just verify the requester matches the number's billing
-- contact and then approve.
--
-- The state machine is intentionally explicit because each transition is
-- evidence-bearing (LOA filed, FOC granted, customer notified). Compliance
-- audits inspect this table.

CREATE TABLE IF NOT EXISTS number_port_requests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    -- 'PORT_IN' (TO us) | 'PORT_OUT' (FROM us)
    direction           TEXT NOT NULL CHECK (direction IN ('PORT_IN','PORT_OUT')),
    -- E.164 phone number being ported.
    phone_number        TEXT NOT NULL,
    -- The sender row this port is associated with (target for port-in;
    -- source for port-out).
    sender_id           UUID,
    -- Losing carrier (for port-in) or gaining carrier (for port-out).
    other_carrier       TEXT,
    other_account_number TEXT,
    other_pin           TEXT,
    -- Service address required by NANP rules (for US port-ins).
    service_address     JSONB,
    -- Authorized contact details on the LOA.
    authorized_name     TEXT NOT NULL,
    authorized_email    TEXT,
    authorized_phone    TEXT,
    -- 'DRAFT' | 'SUBMITTED' | 'PENDING_DOCS' | 'FOC_GRANTED' | 'COMPLETED'
    --   | 'REJECTED' | 'CANCELED' | 'EXCEPTION'
    status              TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SUBMITTED','PENDING_DOCS','FOC_GRANTED',
                          'COMPLETED','REJECTED','CANCELED','EXCEPTION')),
    -- Upstream provider's port ticket id (for tracking).
    upstream_ticket_id  TEXT,
    -- FOC date — when the port actually executes. Set when upstream grants.
    foc_at              TIMESTAMPTZ,
    -- Reason for REJECTED or EXCEPTION states.
    rejection_reason    TEXT,
    -- LOA + bill PDF references in object storage (S3 keys).
    loa_document_key    TEXT,
    bill_document_key   TEXT,
    -- Free-form notes from the porting agent.
    notes               TEXT,
    submitted_at        TIMESTAMPTZ,
    completed_at        TIMESTAMPTZ,
    canceled_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS number_port_requests_tenant_idx
    ON number_port_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS number_port_requests_active_idx
    ON number_port_requests (status, foc_at)
    WHERE status IN ('SUBMITTED','PENDING_DOCS','FOC_GRANTED');
CREATE UNIQUE INDEX IF NOT EXISTS number_port_requests_active_number_idx
    ON number_port_requests (phone_number)
    WHERE status IN ('SUBMITTED','PENDING_DOCS','FOC_GRANTED');

-- Per-step history: every state change writes one row. Useful for
-- compliance ("show me the chain of custody for this port") and for
-- post-incident analysis when a port goes sideways.
CREATE TABLE IF NOT EXISTS number_port_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id      UUID NOT NULL REFERENCES number_port_requests(id) ON DELETE CASCADE,
    -- 'STATUS_CHANGE' | 'NOTE' | 'UPSTREAM_UPDATE' | 'DOCS_RECEIVED' | 'CUSTOMER_NOTIFIED'
    event_type      TEXT NOT NULL,
    from_status     TEXT,
    to_status       TEXT,
    actor_id        UUID,
    actor_kind      TEXT,        -- 'tenant_member' | 'upstream_webhook' | 'system'
    message         TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS number_port_events_request_idx
    ON number_port_events (request_id, created_at DESC);
