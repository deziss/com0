-- Geo-fenced send enforcement.
--
-- Compliance + sanctions + carrier policy all require us to refuse
-- certain combinations of (sender country, recipient country, channel):
--
--   • US sanctions: never send to Cuba, Iran, North Korea, Syria, Crimea/
--     Sevastopol regardless of channel.
--   • Carrier policy: A2P SMS into Vietnam requires pre-registration.
--   • Tenant policy: an EU-only tenant wants a hard "never send outside
--     EU" guard so a misconfigured workflow can't cross the border.
--
-- Two rule types:
--   GLOBAL — enforced for all tenants regardless of opt-out (sanctions).
--   TENANT — tenant-specific allowlist / denylist.
--
-- The send pipeline calls `evaluate(...)` before dispatch; a BLOCKED
-- verdict drops the message into the DLQ with `geo-fence` as the reason.

CREATE TABLE IF NOT EXISTS geo_fences (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL tenant_id = global rule. Operators (com0 staff) own these.
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('GLOBAL','TENANT')),
    -- 'BLOCK' (refuse) | 'ALLOWLIST_ONLY' (refuse anything NOT in `allowed_*`).
    rule_kind       TEXT NOT NULL CHECK (rule_kind IN ('BLOCK','ALLOWLIST_ONLY')),
    -- Channels the rule applies to. '*' means all.
    channels        TEXT[] NOT NULL DEFAULT ARRAY['*']::TEXT[],
    -- For BLOCK rules: countries to refuse. For ALLOWLIST_ONLY: the
    -- only countries allowed.
    countries       TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Optional region restriction inside a country (e.g. 'CRIMEA').
    -- Free-form text; the resolver maps recipient → region via a
    -- prefix table maintained by the lookup module.
    regions         TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Whether the sender country also applies. NULL = recipient-only.
    sender_countries TEXT[],
    -- Human-readable reason that shows up in the DLQ row + audit log.
    reason          TEXT NOT NULL,
    -- 'SANCTIONS','CARRIER_POLICY','TENANT_POLICY','DPA','OTHER'.
    category        TEXT NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Optional override TTL: a sales-engineering exception that
    -- expires automatically. After expiry the rule re-enables itself.
    override_until  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS geo_fences_lookup_idx
    ON geo_fences (scope, enabled);
CREATE INDEX IF NOT EXISTS geo_fences_tenant_idx
    ON geo_fences (tenant_id, enabled) WHERE tenant_id IS NOT NULL;

-- Decisions ledger — every BLOCK is logged for compliance evidence.
-- A nightly sweep purges rows past the tenant's retention window.
CREATE TABLE IF NOT EXISTS geo_fence_decisions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID,
    fence_id        UUID REFERENCES geo_fences(id) ON DELETE SET NULL,
    sender_country  TEXT,
    recipient_country TEXT,
    recipient_region TEXT,
    channel         TEXT NOT NULL,
    decision        TEXT NOT NULL CHECK (decision IN ('ALLOW','BLOCK','ALLOWLIST_REJECT')),
    reason          TEXT,
    decided_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS geo_fence_decisions_tenant_idx
    ON geo_fence_decisions (tenant_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS geo_fence_decisions_message_idx
    ON geo_fence_decisions (message_id) WHERE message_id IS NOT NULL;
