-- Email bounce and complaint events from provider webhooks
CREATE TABLE IF NOT EXISTS email_bounce_events (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  message_id      UUID,
  provider        TEXT NOT NULL,
  provider_event_id TEXT,
  event_type      TEXT NOT NULL,   -- BOUNCE | COMPLAINT | UNSUBSCRIBE | SPAM_REPORT
  bounce_type     TEXT,            -- HARD | SOFT | TRANSIENT
  bounce_subtype  TEXT,            -- GENERAL | NOEMAIL | SUPPRESSED | UNDETERMINED
  recipient       TEXT NOT NULL,
  diagnostic_code TEXT,
  feedback_type   TEXT,            -- for complaints: abuse | auth-failure | fraud | etc
  raw_payload     JSONB NOT NULL DEFAULT '{}',
  processed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ebe_event_type_ck CHECK (event_type IN ('BOUNCE','COMPLAINT','UNSUBSCRIBE','SPAM_REPORT')),
  CONSTRAINT ebe_bounce_type_ck CHECK (bounce_type IS NULL OR bounce_type IN ('HARD','SOFT','TRANSIENT'))
) PARTITION BY RANGE (processed_at);
CREATE TABLE IF NOT EXISTS email_bounce_events_default PARTITION OF email_bounce_events DEFAULT;
CREATE INDEX IF NOT EXISTS ebe_project_idx     ON email_bounce_events(project_id, processed_at);
CREATE INDEX IF NOT EXISTS ebe_recipient_idx   ON email_bounce_events(recipient, processed_at);
CREATE INDEX IF NOT EXISTS ebe_message_idx     ON email_bounce_events(message_id) WHERE message_id IS NOT NULL;

-- Suppression list entries (auto-added on hard bounce / complaint)
CREATE TABLE IF NOT EXISTS email_suppression_entries (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  email           TEXT NOT NULL,
  reason          TEXT NOT NULL,   -- HARD_BOUNCE | COMPLAINT | MANUAL | UNSUBSCRIBE
  source_event_id UUID,
  added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ,     -- NULL = permanent
  removed_at      TIMESTAMPTZ,
  removed_reason  TEXT,
  CONSTRAINT ese_reason_ck CHECK (reason IN ('HARD_BOUNCE','COMPLAINT','MANUAL','UNSUBSCRIBE'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ese_tenant_email_active_ux
  ON email_suppression_entries(tenant_id, email)
  WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS ese_tenant_idx ON email_suppression_entries(tenant_id);

-- Per-sender-domain bounce rate rolling window (15-min buckets)
CREATE TABLE IF NOT EXISTS email_bounce_rate_buckets (
  domain          TEXT NOT NULL,
  tenant_id       UUID NOT NULL,
  bucket_start    TIMESTAMPTZ NOT NULL,
  sends           INTEGER NOT NULL DEFAULT 0,
  bounces         INTEGER NOT NULL DEFAULT 0,
  complaints      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (domain, tenant_id, bucket_start)
);
CREATE INDEX IF NOT EXISTS ebrb_tenant_domain_idx ON email_bounce_rate_buckets(tenant_id, domain, bucket_start DESC);
