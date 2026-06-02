-- Campaign message queue: one row per (campaign × contact × channel).
-- Queued by the expansion worker, drained by the dispatcher.

CREATE TABLE IF NOT EXISTS campaign_messages (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id  UUID         NOT NULL,
  contact_id   UUID         NOT NULL,
  channel      VARCHAR(20)  NOT NULL,
  status       VARCHAR(20)  NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','SENDING','SENT','DELIVERED','FAILED','SKIPPED')),
  message_id   UUID,                    -- set once the message row is created
  queued_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ,
  tenant_id    UUID,                    -- denorm for partitioning / RLS
  project_id   UUID,                    -- denorm for analytics
  UNIQUE (campaign_id, contact_id)
);

CREATE INDEX IF NOT EXISTS cm_campaign_status_idx
  ON campaign_messages (campaign_id, status, queued_at ASC);
CREATE INDEX IF NOT EXISTS cm_contact_idx
  ON campaign_messages (contact_id, queued_at DESC);
