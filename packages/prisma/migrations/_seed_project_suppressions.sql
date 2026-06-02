-- Per-project suppression list: contacts that must not be messaged on a channel.
-- Populated from unsubscribes, bounces, and manual entries.

CREATE TABLE IF NOT EXISTS project_suppressions (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID         NOT NULL,
  project_id  UUID         NOT NULL,
  channel     VARCHAR(20)  NOT NULL
              CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  -- The normalised identifier: email address, E.164 phone, etc.
  identifier  VARCHAR(320) NOT NULL,
  reason      VARCHAR(40)  NOT NULL DEFAULT 'UNSUBSCRIBE'
              CHECK (reason IN ('UNSUBSCRIBE','BOUNCE_HARD','BOUNCE_SOFT','SPAM_COMPLAINT',
                                'GDPR_ERASURE','MANUAL','CARRIER_BLOCK')),
  source      VARCHAR(40),             -- e.g. 'SENDGRID_WEBHOOK','MANUAL_IMPORT'
  created_by  UUID,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ,
  UNIQUE (project_id, channel, identifier)
);

CREATE INDEX IF NOT EXISTS ps_tenant_channel_idx
  ON project_suppressions (tenant_id, channel);
CREATE INDEX IF NOT EXISTS ps_identifier_idx
  ON project_suppressions (identifier, channel);
