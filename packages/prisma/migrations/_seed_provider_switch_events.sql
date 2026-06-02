-- Auto-generated seed file for provider_switch_events

CREATE TABLE IF NOT EXISTS provider_switch_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  project_id UUID,
  channel VARCHAR(50) NOT NULL,
  message_id UUID,
  from_provider VARCHAR(50) NOT NULL,
  to_provider VARCHAR(50) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  slot_order INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON provider_switch_events (project_id, channel, created_at DESC);
