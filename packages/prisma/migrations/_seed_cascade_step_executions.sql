-- Auto-generated seed file for cascade_step_executions

CREATE TABLE IF NOT EXISTS cascade_step_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
