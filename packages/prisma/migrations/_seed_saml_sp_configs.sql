-- Auto-generated seed file for saml_sp_configs

CREATE TABLE IF NOT EXISTS saml_sp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
