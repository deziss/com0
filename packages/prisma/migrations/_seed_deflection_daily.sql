-- Daily deflection / AI-handoff aggregate rollup.
-- Populated incrementally from deflection_events by a background job.

CREATE TABLE IF NOT EXISTS deflection_daily (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID         NOT NULL,
  project_id          UUID         NOT NULL,
  day                 DATE         NOT NULL,
  channel             VARCHAR(20),
  agent_id            UUID,
  auto_resolved       INT          NOT NULL DEFAULT 0,
  handed_off          INT          NOT NULL DEFAULT 0,
  abandoned           INT          NOT NULL DEFAULT 0,
  total_handled       INT          NOT NULL DEFAULT 0,
  cost_cents          BIGINT       NOT NULL DEFAULT 0,
  avg_handle_time_ms  INT,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
);

CREATE UNIQUE INDEX IF NOT EXISTS deflection_daily_tenant_project_day_channel_agent_ux
  ON deflection_daily (tenant_id, project_id, day, COALESCE(channel,''), COALESCE(agent_id,'00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX IF NOT EXISTS deflection_daily_tenant_day_idx
  ON deflection_daily (tenant_id, project_id, day DESC);
