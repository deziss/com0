-- Auto-generated seed file for stir_shaken_token_log

CREATE TABLE IF NOT EXISTS stir_shaken_token_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  message_id UUID,
  call_id UUID,
  from_number TEXT NOT NULL,
  to_number TEXT NOT NULL,
  attestation VARCHAR(1) NOT NULL,
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stir_shaken_token_log_tenant_created_idx ON stir_shaken_token_log (tenant_id, created_at DESC);
