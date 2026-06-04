-- Auto-generated seed file for billing_refunds

CREATE TABLE IF NOT EXISTS billing_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID,
  tenant_id UUID,
  amount_micros_usd BIGINT,
  reason VARCHAR(255),
  status VARCHAR(50),
  requested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
