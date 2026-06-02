-- Per-channel quota allocator.
--
-- `limits` enforces *plan-level* caps (total messages/month). `quotas`
-- handles the next layer: dividing a tenant's monthly capacity across
-- projects + channels so one project's marketing blast doesn't starve
-- another's transactional sends.
--
-- Allocations are hierarchical:
--   tenant ─┬── project A ─┬── SMS:   50k / month
--           │              ├── email: 500k / month
--           │              └── voice: 1k min
--           └── project B ─┴── ...
--
-- The send pipeline calls `reserve(tenant, project, channel, n)` before
-- dispatch — succeeds if the bucket has headroom, fails fast otherwise.
-- Counters reset on each billing period (default: calendar month).

CREATE TABLE IF NOT EXISTS channel_quota_allocations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- 'SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM'.
    channel         TEXT NOT NULL,
    -- Allocated capacity for the current period. Capacity is in *channel
    -- native units*: SMS=segments, email=messages, voice=minutes, push=
    -- notifications, etc.
    period_capacity BIGINT NOT NULL,
    consumed        BIGINT NOT NULL DEFAULT 0,
    -- Period anchor. The reset worker picks 'MONTHLY' rows on the 1st,
    -- 'WEEKLY' on Mondays. 'ROLLING_30D' resets continuously.
    period_kind     TEXT NOT NULL DEFAULT 'MONTHLY'
        CHECK (period_kind IN ('DAILY','WEEKLY','MONTHLY','ROLLING_30D')),
    period_start    TIMESTAMPTZ NOT NULL DEFAULT date_trunc('month', now()),
    period_end      TIMESTAMPTZ NOT NULL DEFAULT (date_trunc('month', now()) + INTERVAL '1 month'),
    -- Optional overage policy. 'HARD_BLOCK' (default), 'SOFT_ALERT'
    -- (send anyway, fire alert), 'BURST_X' (allow up to X% over).
    overage_policy  TEXT NOT NULL DEFAULT 'HARD_BLOCK'
        CHECK (overage_policy IN ('HARD_BLOCK','SOFT_ALERT','BURST_10','BURST_25','BURST_50')),
    -- Set when the bucket exhausts so the dashboard can surface "you hit
    -- your SMS cap on day 17 of the period".
    exhausted_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_quota_allocations_tenant_project_channel_ux 
    ON channel_quota_allocations (tenant_id, COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), channel);

CREATE INDEX IF NOT EXISTS channel_quota_lookup_idx
    ON channel_quota_allocations (tenant_id, project_id, channel);
CREATE INDEX IF NOT EXISTS channel_quota_reset_idx
    ON channel_quota_allocations (period_end) WHERE period_kind <> 'ROLLING_30D';
