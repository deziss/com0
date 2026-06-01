-- Auto-generated seed file for voice_ivr_trace

CREATE TABLE IF NOT EXISTS voice_ivr_trace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
