-- Provider health snapshots: rolling health-check results for each
-- (provider × channel) pair. Written by the health-poller worker.

CREATE TABLE IF NOT EXISTS provider_health (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- e.g. 'SENDGRID','TWILIO','META','INFOBIP'
  provider        VARCHAR(40)  NOT NULL,
  channel         VARCHAR(20)  NOT NULL
                  CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  status          VARCHAR(20)  NOT NULL DEFAULT 'UNKNOWN'
                  CHECK (status IN ('HEALTHY','DEGRADED','DOWN','UNKNOWN')),
  latency_ms      INT,
  error_rate      NUMERIC(5,4),         -- 0.00–1.00
  last_checked_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  -- Optional: last raw API status-page JSON
  raw_json        JSONB,
  tenant_id       UUID,                 -- NULL = global / platform-level
  project_id      UUID,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_health_tenant_provider_channel_ux
  ON provider_health (COALESCE(tenant_id,'00000000-0000-0000-0000-000000000000'::uuid), provider, channel);

CREATE INDEX IF NOT EXISTS ph_provider_channel_idx
  ON provider_health (provider, channel, last_checked_at DESC);
CREATE INDEX IF NOT EXISTS ph_status_idx
  ON provider_health (status, last_checked_at DESC)
  WHERE status <> 'HEALTHY';
