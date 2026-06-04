-- Email bounce events + suppression list + per-domain rate buckets.
-- bounce-handler.service.ts inserts into all three tables.

CREATE TABLE email_bounce_events (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  message_id        UUID,
  provider          VARCHAR(60)   NOT NULL,
  provider_event_id VARCHAR(255),
  event_type        VARCHAR(60)   NOT NULL,
  bounce_type       VARCHAR(60),
  bounce_subtype    VARCHAR(60),
  recipient         VARCHAR(320)  NOT NULL,
  diagnostic_code   VARCHAR(512),
  feedback_type     VARCHAR(60),
  raw_payload       JSONB,
  processed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON email_bounce_events (tenant_id, created_at DESC);
CREATE INDEX ON email_bounce_events (project_id, created_at DESC);
CREATE INDEX ON email_bounce_events (tenant_id, recipient);
CREATE INDEX ON email_bounce_events (provider_event_id) WHERE provider_event_id IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE email_suppression_entries (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  email         VARCHAR(320) NOT NULL,
  reason        VARCHAR(60)  NOT NULL,
  source_event_id UUID,
  expires_at    TIMESTAMPTZ,
  removed_at    TIMESTAMPTZ,
  removed_reason VARCHAR(120),
  added_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
  -- partial unique enforced in service: WHERE removed_at IS NULL
);

CREATE INDEX ON email_suppression_entries (tenant_id, email);
CREATE INDEX ON email_suppression_entries (tenant_id, added_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE email_bounce_rate_buckets (
  domain        VARCHAR(255)  NOT NULL,
  tenant_id     UUID          NOT NULL,
  bucket_start  TIMESTAMPTZ   NOT NULL,
  sends         BIGINT        NOT NULL DEFAULT 0,
  bounces       BIGINT        NOT NULL DEFAULT 0,
  complaints    BIGINT        NOT NULL DEFAULT 0,
  PRIMARY KEY   (domain, tenant_id, bucket_start)
);

CREATE INDEX ON email_bounce_rate_buckets (tenant_id, bucket_start DESC);

