-- Auto-generated seed file for contact_timeline_pins

CREATE TABLE IF NOT EXISTS contact_timeline_pins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
