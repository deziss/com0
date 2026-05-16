-- Projects: logical namespaces within a tenant.
-- Each project has its own API keys, rate limits, budget caps,
-- webhook endpoints, and sender identities. Env differentiates
-- development/staging from production sends.

CREATE TABLE projects (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  slug            VARCHAR(63)   NOT NULL,
  name            VARCHAR(120)  NOT NULL,
  description     VARCHAR(280),
  env             VARCHAR(12)   NOT NULL DEFAULT 'DEVELOPMENT'
                                CHECK (env IN ('DEVELOPMENT','STAGING','PRODUCTION')),
  webhook_secret  VARCHAR(64)   NOT NULL,
  -- Per-project budget cap; soft alert at 80 %, hard block at 100 %
  budget_usd      NUMERIC(12,4),
  rate_limit_rps  INT,                      -- aggregate per-second send limit
  timezone        VARCHAR(60)   NOT NULL DEFAULT 'UTC',
  metadata_json   JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ,
  UNIQUE (tenant_id, slug)
);

CREATE INDEX ON projects (tenant_id) WHERE deleted_at IS NULL;
-- Used by FK checks in workflow_runs, conversations, etc.
CREATE INDEX ON projects (id, tenant_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE project_settings (
  project_id              UUID          PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  -- Message body retention in days; NULL = tenant-level default
  message_retention_days  INT,
  -- PII hard-delete after N days (DSR / GDPR compliance)
  pii_retention_days      INT,
  -- Maximum send volume per calendar day across all channels
  daily_send_cap          INT,
  -- Hard-pause sending when bounce rate exceeds this fraction
  bounce_rate_threshold   NUMERIC(4,3)  DEFAULT 0.05,
  -- Quiet-hours window (UTC HH:MM); respected by scheduler + batch-send
  quiet_hours_start       TIME,
  quiet_hours_end         TIME,
  -- Appended to every outbound email as the unsubscribe footer block
  unsubscribe_footer      TEXT,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT now()
);
