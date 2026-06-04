-- Email-level tracking events (open, click, unsubscribe) decoded from
-- pixel/redirect webhooks. These are the raw events; the heatmap worker
-- rolls them up into email_heatmap_* aggregates.

CREATE TABLE IF NOT EXISTS email_tracking_events (
  id             UUID         DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL,
  project_id     UUID,
  message_id     UUID,                    -- FK to messages (soft ref for speed)
  template_id    UUID,
  -- 'OPEN' | 'CLICK' | 'UNSUBSCRIBE' | 'SPAM_COMPLAINT' | 'BOUNCE'
  kind           VARCHAR(20)  NOT NULL
                 CHECK (kind IN ('OPEN','CLICK','UNSUBSCRIBE','SPAM_COMPLAINT','BOUNCE')),
  link_url       TEXT,                    -- for CLICK events
  dom_zone       VARCHAR(40),             -- 'header'|'hero'|'body'|'cta'|'footer'|'unknown'
  -- Hashed recipient address — used for unique-open/unique-click counting;
  -- never stores the raw email address here for privacy.
  recipient_hash VARCHAR(64),
  ip_address     INET,
  user_agent     TEXT,
  occurred_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE IF NOT EXISTS email_tracking_events_default
  PARTITION OF email_tracking_events DEFAULT;

CREATE INDEX IF NOT EXISTS ete_message_idx
  ON email_tracking_events (message_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ete_template_idx
  ON email_tracking_events (template_id, kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ete_tenant_idx
  ON email_tracking_events (tenant_id, occurred_at DESC);
