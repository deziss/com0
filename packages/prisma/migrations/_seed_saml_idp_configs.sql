-- Auto-generated seed file for saml_idp_configs

CREATE TABLE IF NOT EXISTS saml_idp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  entry_point TEXT NOT NULL,
  issuer TEXT NOT NULL,
  cert TEXT NOT NULL,
  slo_url TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON saml_idp_configs (tenant_id) WHERE enabled = true;
