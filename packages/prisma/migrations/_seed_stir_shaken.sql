-- STIR/SHAKEN attestation certificates per phone number
CREATE TABLE IF NOT EXISTS stir_shaken_certificates (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL,
  number_id         UUID NOT NULL,
  attestation_level TEXT NOT NULL,
  origination_id    TEXT,
  cert_url          TEXT,
  cert_fingerprint  TEXT,
  provider          TEXT NOT NULL DEFAULT 'TRANSNEXUS',
  status            TEXT NOT NULL DEFAULT 'PENDING',
  issued_at         TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  revocation_reason TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ss_cert_attest_ck CHECK (attestation_level IN ('A','B','C')),
  CONSTRAINT ss_cert_status_ck CHECK (status IN ('PENDING','ACTIVE','REVOKED','EXPIRED')),
  CONSTRAINT ss_cert_provider_ck CHECK (provider IN ('TRANSNEXUS','NEUSTAR','ICONECTIV','INTERNAL'))
);
CREATE INDEX IF NOT EXISTS ss_certs_tenant_idx ON stir_shaken_certificates(tenant_id);
CREATE INDEX IF NOT EXISTS ss_certs_number_idx ON stir_shaken_certificates(number_id);
CREATE UNIQUE INDEX IF NOT EXISTS ss_certs_number_active_ux
  ON stir_shaken_certificates(number_id) WHERE status = 'ACTIVE';

-- CNAM (Caller Name) registrations
CREATE TABLE IF NOT EXISTS cnam_registrations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  number_id        UUID NOT NULL,
  display_name     TEXT NOT NULL,
  provider         TEXT NOT NULL DEFAULT 'TRANSNEXUS',
  status           TEXT NOT NULL DEFAULT 'PENDING',
  submitted_at     TIMESTAMPTZ,
  activated_at     TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cnam_status_ck   CHECK (status   IN ('PENDING','ACTIVE','REJECTED','CANCELLED')),
  CONSTRAINT cnam_provider_ck CHECK (provider IN ('TRANSNEXUS','BANDWIDTH','NEUSTAR'))
);
CREATE INDEX IF NOT EXISTS cnam_tenant_idx ON cnam_registrations(tenant_id);
CREATE INDEX IF NOT EXISTS cnam_number_idx ON cnam_registrations(number_id);

-- FCC robocall mitigation program certification
CREATE TABLE IF NOT EXISTS robocall_mitigation_registrations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL,
  company_name        TEXT NOT NULL,
  fcc_filer_id        TEXT,
  mitigation_program  TEXT NOT NULL,
  certification_text  TEXT NOT NULL,
  certified_at        TIMESTAMPTZ,
  status              TEXT NOT NULL DEFAULT 'PENDING',
  expires_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rmr_status_ck CHECK (status IN ('PENDING','CERTIFIED','EXPIRED','WITHDRAWN'))
);
CREATE INDEX IF NOT EXISTS rmr_tenant_idx ON robocall_mitigation_registrations(tenant_id);

-- Per-call PASSporT token audit log (hash only, never raw token)
CREATE TABLE IF NOT EXISTS stir_shaken_token_log (
  id           UUID DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  message_id   UUID,
  call_id      TEXT,
  from_number  TEXT NOT NULL,
  to_number    TEXT NOT NULL,
  attestation  TEXT NOT NULL,
  token_hash   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ss_log_attest_ck CHECK (attestation IN ('A','B','C')),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS stir_shaken_token_log_default PARTITION OF stir_shaken_token_log DEFAULT;
CREATE INDEX IF NOT EXISTS ss_token_log_tenant_idx ON stir_shaken_token_log(tenant_id, created_at);
