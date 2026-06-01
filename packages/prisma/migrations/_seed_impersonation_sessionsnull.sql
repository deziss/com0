-- Auto-generated seed file for impersonation_sessionsnull

CREATE TABLE IF NOT EXISTS impersonation_sessionsnull (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
