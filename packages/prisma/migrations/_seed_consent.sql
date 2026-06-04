-- Consent definitions (what tenants ask for, versioned)
CREATE TABLE IF NOT EXISTS consent_definitions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  name        TEXT NOT NULL,
  channel     TEXT NOT NULL,
  purpose     TEXT NOT NULL,          -- MARKETING | TRANSACTIONAL | SERVICE | RESEARCH
  description TEXT NOT NULL,
  legal_basis TEXT NOT NULL DEFAULT 'CONSENT',  -- CONSENT | LEGITIMATE_INTEREST | CONTRACT | LEGAL_OBLIGATION
  version     INTEGER NOT NULL DEFAULT 1,
  is_current  BOOLEAN NOT NULL DEFAULT true,
  locale      TEXT NOT NULL DEFAULT 'en',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cd_purpose_ck CHECK (purpose IN ('MARKETING','TRANSACTIONAL','SERVICE','RESEARCH')),
  CONSTRAINT cd_legal_ck   CHECK (legal_basis IN ('CONSENT','LEGITIMATE_INTEREST','CONTRACT','LEGAL_OBLIGATION'))
);
CREATE UNIQUE INDEX IF NOT EXISTS cd_project_name_version_ux ON consent_definitions(project_id, name, version);
CREATE INDEX IF NOT EXISTS cd_project_current_idx ON consent_definitions(project_id) WHERE is_current = true;

-- Contact consent records (one row per contact × definition × grant/revoke)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' 
          AND c.relname = 'consent_records'
          AND c.relkind <> 'p'
    ) THEN
        DROP TABLE public.consent_records CASCADE;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS consent_records (
  id              UUID DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  contact_id      UUID NOT NULL,
  definition_id   UUID NOT NULL REFERENCES consent_definitions(id),
  action          TEXT NOT NULL,   -- GRANT | REVOKE | WITHDRAW | EXPIRE
  consent_given   BOOLEAN NOT NULL,
  channel         TEXT,
  ip_address_enc  BYTEA,           -- AES-GCM encrypted for GDPR
  user_agent      TEXT,
  capture_url     TEXT,
  form_id         UUID,            -- FK to optin_forms if applicable
  proof_hash      TEXT,            -- SHA-256 of (contactId+definitionId+timestamp+ip)
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ,
  PRIMARY KEY (id, occurred_at),
  CONSTRAINT cr_action_ck CHECK (action IN ('GRANT','REVOKE','WITHDRAW','EXPIRE'))
) PARTITION BY RANGE (occurred_at);
CREATE TABLE IF NOT EXISTS consent_records_default PARTITION OF consent_records DEFAULT;
CREATE INDEX IF NOT EXISTS cr_contact_def_idx ON consent_records(contact_id, definition_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS cr_project_occurred_idx ON consent_records(project_id, occurred_at DESC);

-- Current consent state per contact × definition (materialized for hot-path checks)
CREATE TABLE IF NOT EXISTS consent_state (
  project_id    UUID NOT NULL,
  contact_id    UUID NOT NULL,
  definition_id UUID NOT NULL REFERENCES consent_definitions(id),
  consent_given BOOLEAN NOT NULL,
  last_record_id UUID NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, contact_id, definition_id)
);
CREATE INDEX IF NOT EXISTS cs_contact_idx ON consent_state(contact_id);
