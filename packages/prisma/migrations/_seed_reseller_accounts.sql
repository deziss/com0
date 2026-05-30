-- Reseller / agency tenant hierarchy.
--
-- Some customers are agencies that resell Com0 to their own clients.
-- They need:
--   • Multi-tenant ownership: one agency tenant manages N child tenants.
--   • Visibility: agency operators see + manage child tenants from one
--     login (no juggling logins).
--   • Margin: child tenants are billed by the agency, not directly by us.
--   • Optional white-label: child tenants see the agency's brand.
--
-- We model this as a flat parent→child relation (one-level reseller
-- tree — deep nesting becomes a tax/billing nightmare).

CREATE TABLE IF NOT EXISTS reseller_relationships (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    child_tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Margin the agency keeps. Expressed as basis points of underlying
    -- platform cost (e.g. 2500 = 25%). The agency invoices the child
    -- at platform-cost × (1 + margin); we invoice the parent for
    -- platform-cost only.
    margin_bps      INTEGER NOT NULL DEFAULT 0
        CHECK (margin_bps BETWEEN 0 AND 100000),
    -- Billing mode:
    --   PASS_THROUGH — child gets a direct invoice from Com0, agency
    --                  sees usage but doesn't bill.
    --   AGENCY_BILLED — child pays the agency, Com0 invoices the agency
    --                   for aggregated usage.
    billing_mode    TEXT NOT NULL DEFAULT 'PASS_THROUGH'
        CHECK (billing_mode IN ('PASS_THROUGH','AGENCY_BILLED')),
    -- White-label: child sees the agency's brand (logo, domain) in the
    -- hosted pages they expose to their own customers.
    whitelabel_brand JSONB,
    -- Operator-permissions matrix — what the agency can do in the child
    -- account. Defaults to read-only.
    permissions     JSONB NOT NULL DEFAULT '{"read":true,"write":false,"billing":false}',
    -- 'ACTIVE' (current relationship) | 'PAUSED' | 'TERMINATED'.
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','PAUSED','TERMINATED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    terminated_at   TIMESTAMPTZ,
    created_by      UUID,
    -- Each child has at most one parent (a child can't be resold across
    -- two agencies — too much margin double-counting risk).
    UNIQUE (child_tenant_id)
);

CREATE INDEX IF NOT EXISTS reseller_relationships_parent_idx
    ON reseller_relationships (parent_tenant_id, state);
CREATE INDEX IF NOT EXISTS reseller_relationships_active_idx
    ON reseller_relationships (state) WHERE state = 'ACTIVE';

-- Per-period margin ledger — when we bill the agency, we snapshot the
-- platform cost + agency margin per child for auditability.
CREATE TABLE IF NOT EXISTS reseller_margin_ledger (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    relationship_id UUID NOT NULL REFERENCES reseller_relationships(id) ON DELETE CASCADE,
    period_start    TIMESTAMPTZ NOT NULL,
    period_end      TIMESTAMPTZ NOT NULL,
    platform_cost_cents BIGINT NOT NULL,
    agency_margin_cents BIGINT NOT NULL,
    -- Tracks whether this row has been flushed to the billing system.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','INVOICED','VOIDED')),
    invoice_ref     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (relationship_id, period_start, period_end)
);
