-- Auto-generated seed file for provider_switch_events

CREATE TABLE IF NOT EXISTS provider_switch_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
