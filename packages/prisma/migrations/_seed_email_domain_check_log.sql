-- Auto-generated seed file for email_domain_check_log

CREATE TABLE IF NOT EXISTS email_domain_check_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
