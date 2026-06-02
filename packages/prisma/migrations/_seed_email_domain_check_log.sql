-- Append-only log of every DNS poll result for email sender domains.
-- One row per (domain × DNS record type × poll run).

CREATE TABLE IF NOT EXISTS email_domain_check_log (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id     UUID         NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  -- Which record was checked: 'SPF' | 'DKIM' | 'DMARC'
  record_type   VARCHAR(10)  NOT NULL CHECK (record_type IN ('SPF','DKIM','DMARC')),
  -- Optional FK to the DKIM keypair row (for DKIM checks)
  dkim_key_id   UUID         REFERENCES email_dkim_keys(id) ON DELETE SET NULL,
  passed        BOOLEAN      NOT NULL,
  -- What we actually observed in DNS at check time (may be NULL if lookup failed)
  actual_value  TEXT,
  -- The value we expected to see
  expected_value TEXT,
  error_message TEXT,
  checked_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  tenant_id     UUID,                 -- denorm for partitioning
  project_id    UUID
);

CREATE INDEX IF NOT EXISTS email_dcl_domain_idx
  ON email_domain_check_log (domain_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS email_dcl_failed_idx
  ON email_domain_check_log (domain_id, record_type, checked_at DESC)
  WHERE passed = FALSE;
