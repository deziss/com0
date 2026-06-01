-- Auto-generated seed file for channel_quota_allocations

CREATE TABLE IF NOT EXISTS channel_quota_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
