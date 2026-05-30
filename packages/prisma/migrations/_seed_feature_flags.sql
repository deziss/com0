-- Tenant feature flags.
--
-- Production needs a fast way to gate features:
--   • Risk-managed launches: roll WhatsApp Flows out to 5% of tenants
--     this week, watch error rates, ramp to 50%, then 100%.
--   • Enterprise overrides: this Business-tier tenant signed a contract
--     that includes the "beta" voice agent — flip them on individually
--     without touching anyone else.
--   • Kill switches: a regional carrier outage means we disable SMS in
--     a region globally until they're back.
--
-- Two tables:
--   feature_flags        — definition + default rollout (percentage).
--   feature_flag_overrides — per-tenant explicit on/off (wins over %).
--
-- Resolution at read time: if an override exists, use it. Otherwise,
-- bucket the tenant id deterministically into [0, 100) and compare to
-- the flag's rollout_percentage. Bucketing is deterministic so a tenant
-- doesn't flip in and out as rollout creeps up.

CREATE TABLE IF NOT EXISTS feature_flags (
    key             TEXT PRIMARY KEY,
    description     TEXT NOT NULL,
    -- 'BOOLEAN' (on/off) | 'STRING' (e.g. provider routing variant) |
    -- 'JSON' (configuration blob).
    flag_kind       TEXT NOT NULL DEFAULT 'BOOLEAN'
        CHECK (flag_kind IN ('BOOLEAN','STRING','JSON')),
    -- Default value when nothing else matches. For BOOLEAN this is
    -- 'true'/'false'; for STRING it's the string; for JSON, the JSON.
    default_value   TEXT NOT NULL DEFAULT 'false',
    -- Percentage rollout 0..100. Bucketing is by tenant id. Ignored for
    -- non-BOOLEAN flags (those are explicit-only).
    rollout_percentage SMALLINT NOT NULL DEFAULT 0
        CHECK (rollout_percentage BETWEEN 0 AND 100),
    -- Optional safety: refuse a percentage rollout once an incident
    -- has been recorded against this flag. Cleared by hand.
    rollout_locked  BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'ACTIVE','DEPRECATED','RETIRED' — retired flags fall back to
    -- default and the dashboard surfaces a "clean me up" prompt.
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','DEPRECATED','RETIRED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feature_flag_overrides (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    flag_key        TEXT NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Effective value when this override applies.
    value           TEXT NOT NULL,
    reason          TEXT,
    -- When the override should expire — e.g., "beta access until Q4".
    expires_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (flag_key, tenant_id)
);

CREATE INDEX IF NOT EXISTS feature_flag_overrides_tenant_idx
    ON feature_flag_overrides (tenant_id);
CREATE INDEX IF NOT EXISTS feature_flag_overrides_expiry_idx
    ON feature_flag_overrides (expires_at) WHERE expires_at IS NOT NULL;
