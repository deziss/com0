-- Core message + message-event tables.
-- messages: one row per send/receive request.
-- message_events: append-only status timeline — every state transition,
-- provider callback, delivery receipt, click, open, bounce.
-- Partitioned by occurred_at for efficient time-range queries and
-- cheap per-project retention enforcement via partition drop.

CREATE TABLE messages (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL,
  project_id          UUID          NOT NULL,
  channel             VARCHAR(20)   NOT NULL
                                    CHECK (channel IN
                                      ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                       'PUSH','IN_APP','SOCIAL_DM')),
  direction           VARCHAR(10)   NOT NULL
                                    CHECK (direction IN ('OUTBOUND','INBOUND')),
  status              VARCHAR(20)   NOT NULL DEFAULT 'QUEUED'
                                    CHECK (status IN
                                      ('QUEUED','DISPATCHING','SENT','DELIVERED',
                                       'READ','FAILED','BOUNCED','CANCELLED')),
  idempotency_key     VARCHAR(255),
  to_identifier       VARCHAR(320),
  from_identifier     VARCHAR(320),
  subject             VARCHAR(998),
  body_preview        VARCHAR(255),
  provider            VARCHAR(40),
  provider_message_id VARCHAR(255),
  template_id         UUID,
  campaign_id         UUID,
  contact_id          UUID,
  cost_micros_usd     BIGINT,
  metadata_json       JSONB,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX messages_idempotency_unique
  ON messages (tenant_id, project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX ON messages (tenant_id, project_id, created_at DESC);
CREATE INDEX ON messages (tenant_id, project_id, channel, created_at DESC);
CREATE INDEX ON messages (tenant_id, project_id, contact_id, created_at DESC);
CREATE INDEX ON messages (tenant_id, project_id, campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;
CREATE INDEX ON messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE message_events (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id        UUID        NOT NULL,
  tenant_id         UUID        NOT NULL,
  project_id        UUID        NOT NULL,
  kind              VARCHAR(40) NOT NULL
                                CHECK (kind IN
                                  ('ACCEPTED','QUEUED','DISPATCHING','SENT',
                                   'DELIVERED','READ','OPENED','CLICKED',
                                   'FAILED','BOUNCED','COMPLAINED',
                                   'UNSUBSCRIBED','REPLY_RECEIVED')),
  source            VARCHAR(60),             -- 'api' | 'provider-webhook' | 'scheduler'
  provider_event_id VARCHAR(255),
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  details_json      JSONB
) PARTITION BY RANGE (occurred_at);

CREATE TABLE message_events_default PARTITION OF message_events DEFAULT;

CREATE INDEX ON message_events (tenant_id, project_id, message_id, occurred_at DESC);
CREATE INDEX ON message_events (tenant_id, project_id, occurred_at DESC);
CREATE INDEX ON message_events (tenant_id, project_id, kind, occurred_at DESC);
CREATE INDEX ON message_events (provider_event_id)
  WHERE provider_event_id IS NOT NULL;
