-- Auto-generated seed file for saml_sp_configs

CREATE TABLE IF NOT EXISTS saml_sp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  sp_cert TEXT NOT NULL,
  sp_private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ON saml_sp_configs (tenant_id);
