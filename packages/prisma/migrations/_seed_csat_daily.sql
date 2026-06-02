-- Daily CSAT / NPS aggregate rollup.
-- Updated by a background worker; idempotent via ON CONFLICT.

CREATE TABLE IF NOT EXISTS csat_daily (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL,
  project_id      UUID         NOT NULL,
  day             DATE         NOT NULL,
  channel         VARCHAR(20),
  agent_id        UUID,
  csat_responses  INT          NOT NULL DEFAULT 0,
  csat_score_avg  NUMERIC(5,2),
  nps_responses   INT          NOT NULL DEFAULT 0,
  nps_score       NUMERIC(5,2),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
);

CREATE UNIQUE INDEX IF NOT EXISTS csat_daily_tenant_project_day_channel_agent_ux
  ON csat_daily (tenant_id, project_id, day, COALESCE(channel,''), COALESCE(agent_id,'00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX IF NOT EXISTS csat_daily_tenant_day_idx
  ON csat_daily (tenant_id, project_id, day DESC);
