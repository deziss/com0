-- Per-event usage records powering metered billing (Stripe / Razorpay).
-- One row per billable unit: 1 SMS sent, 1 email, 1 voice minute, etc.
-- Partitioned monthly for cheap aggregation queries and retention control.

CREATE TABLE IF NOT EXISTS usage_records (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID          NOT NULL,
  project_id       UUID,
  subscription_id  UUID,
  metric           VARCHAR(80)   NOT NULL,  -- 'sms.outbound' | 'email.outbound' | 'voice.minutes'
  quantity         BIGINT        NOT NULL DEFAULT 1,
  unit             VARCHAR(20)   NOT NULL DEFAULT 'count'
                                 CHECK (unit IN ('count','minute','mb','token')),
  charged_micros_usd BIGINT,               -- provider cost + margin (NULL until settled)
  provider         VARCHAR(40),
  message_id       UUID,
  idempotency_key  VARCHAR(255),
  occurred_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
) PARTITION BY RANGE (occurred_at);

CREATE TABLE IF NOT EXISTS usage_records_default PARTITION OF usage_records DEFAULT;

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_idempotency
  ON usage_records (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS usage_records_tenant_occurred_idx ON usage_records (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_tenant_project_metric_idx ON usage_records (tenant_id, project_id, metric, occurred_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_tenant_sub_idx ON usage_records (tenant_id, subscription_id, occurred_at DESC);

-- ------------------------------------------------------------------ --
-- Pre-aggregated totals flushed daily by the usage-aggregator worker.
-- Stripe metered billing accepts one aggregate per billing period; the
-- worker reads this table, calls the Stripe Usage Records API, then
-- stamps stripe_usage_record_id.

CREATE TABLE IF NOT EXISTS usage_aggregates (
  id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID        NOT NULL,
  project_id              UUID,
  subscription_id         UUID,
  metric                  VARCHAR(80) NOT NULL,
  period_start            TIMESTAMPTZ NOT NULL,
  period_end              TIMESTAMPTZ NOT NULL,
  quantity                BIGINT      NOT NULL DEFAULT 0,
  charged_micros_usd      BIGINT      NOT NULL DEFAULT 0,
  stripe_usage_record_id  VARCHAR(255),
  flushed_at              TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, metric, period_start, period_end)
);

CREATE INDEX IF NOT EXISTS usage_aggregates_tenant_sub_period_idx ON usage_aggregates (tenant_id, subscription_id, period_start);
CREATE INDEX IF NOT EXISTS usage_aggregates_flushed_at_idx ON usage_aggregates (flushed_at) WHERE flushed_at IS NULL;
