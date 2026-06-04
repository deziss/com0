-- Sender domains (one domain can have multiple DNS records)
CREATE TABLE IF NOT EXISTS email_sender_domains (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  domain          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  spf_expected    TEXT,
  dmarc_expected  TEXT,
  spf_status      TEXT NOT NULL DEFAULT 'PENDING',
  dkim_status     TEXT NOT NULL DEFAULT 'PENDING',
  dmarc_status    TEXT NOT NULL DEFAULT 'PENDING',
  spf_observed    TEXT,
  dmarc_observed  TEXT,
  last_checked_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT esd_status_ck CHECK (status IN ('PENDING','VERIFIED','FAILED','REVOKED')),
  UNIQUE (project_id, domain)
);
CREATE INDEX IF NOT EXISTS email_sender_domains_project_idx ON email_sender_domains(project_id);

-- DNS records to provision per domain (DKIM selectors, SPF, DMARC)
CREATE TABLE IF NOT EXISTS email_dns_records (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id     UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  record_type   TEXT NOT NULL,             -- DKIM | SPF | DMARC | MX | CNAME
  host          TEXT NOT NULL,             -- e.g. "default._domainkey"
  value         TEXT NOT NULL,             -- expected TXT/CNAME value
  priority      INTEGER,                   -- MX priority
  ttl_seconds   INTEGER NOT NULL DEFAULT 3600,
  is_verified   BOOLEAN NOT NULL DEFAULT false,
  verified_at   TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  failure_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT edr_type_ck CHECK (record_type IN ('DKIM','SPF','DMARC','MX','CNAME','TXT'))
);
CREATE INDEX IF NOT EXISTS email_dns_records_domain_idx ON email_dns_records(domain_id);

-- DKIM key pairs (generated per domain, rotatable)
CREATE TABLE IF NOT EXISTS email_dkim_keys (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  selector        TEXT NOT NULL,
  public_key      TEXT NOT NULL,
  private_key_enc BYTEA NOT NULL,           -- encrypted private key
  bit_length      INTEGER NOT NULL DEFAULT 2048,
  algorithm       TEXT NOT NULL DEFAULT 'rsa',
  status          TEXT NOT NULL DEFAULT 'PENDING',
  activated_at    TIMESTAMPTZ,
  rotated_at      TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  retired_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT dkim_status_ck CHECK (status IN ('PENDING','ACTIVE','ROTATING','REVOKED','RETIRED')),
  UNIQUE (domain_id, selector)
);
CREATE INDEX IF NOT EXISTS email_dkim_keys_domain_idx ON email_dkim_keys(domain_id);

-- Verification check log
CREATE TABLE IF NOT EXISTS email_domain_check_log (
  id          UUID DEFAULT gen_random_uuid(),
  domain_id   UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  record_id   UUID NOT NULL REFERENCES email_dns_records(id) ON DELETE CASCADE,
  passed      BOOLEAN NOT NULL,
  actual_value TEXT,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, checked_at)
) PARTITION BY RANGE (checked_at);
CREATE TABLE IF NOT EXISTS email_domain_check_log_default PARTITION OF email_domain_check_log DEFAULT;
CREATE INDEX IF NOT EXISTS email_domain_check_log_domain_idx
  ON email_domain_check_log(domain_id, checked_at);
