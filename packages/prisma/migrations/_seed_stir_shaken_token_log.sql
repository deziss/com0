-- Auto-generated seed file for stir_shaken_token_log

CREATE TABLE IF NOT EXISTS stir_shaken_token_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
