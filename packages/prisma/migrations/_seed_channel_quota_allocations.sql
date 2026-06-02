-- Per-channel quota allocations: divides monthly capacity across projects.
-- Concurrency-safe atomic increment via CTE (see channel-quota.service.ts).

CREATE TABLE IF NOT EXISTS channel_quota_allocations (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL,
  project_id      UUID,                    -- NULL = tenant-wide fallback
  channel         VARCHAR(20)  NOT NULL
                  CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  period_capacity BIGINT       NOT NULL DEFAULT 0,
  consumed        BIGINT       NOT NULL DEFAULT 0,
  period_kind     VARCHAR(20)  NOT NULL DEFAULT 'MONTHLY'
                  CHECK (period_kind IN ('DAILY','WEEKLY','MONTHLY','ROLLING_30D')),
  period_start    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  period_end      TIMESTAMPTZ  NOT NULL DEFAULT (now() + interval '1 month'),
  overage_policy  VARCHAR(20)  NOT NULL DEFAULT 'HARD_BLOCK'
                  CHECK (overage_policy IN ('HARD_BLOCK','SOFT_ALERT','BURST_10','BURST_25','BURST_50')),
  exhausted_at    TIMESTAMPTZ,
  created_by      UUID,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
);

CREATE UNIQUE INDEX IF NOT EXISTS cqa_unique 
  ON channel_quota_allocations (tenant_id, COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), channel);

CREATE INDEX IF NOT EXISTS cqa_tenant_channel_idx
  ON channel_quota_allocations (tenant_id, channel);
CREATE INDEX IF NOT EXISTS cqa_period_reset_idx
  ON channel_quota_allocations (period_end, period_kind)
  WHERE period_kind <> 'ROLLING_30D';
