-- Conversation threading: groups inbound + outbound messages for one
-- contact across channels into a single support thread. All channels
-- normalise into this model; the agent UI shows one thread regardless
-- of whether the contact replied via email, WhatsApp, or SMS.

CREATE TABLE conversations (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  contact_id      UUID,                      -- NULL on anonymous inbounds
  external_id     VARCHAR(255),              -- e.g. Meta thread_id
  channel         VARCHAR(20)   NOT NULL
                                CHECK (channel IN
                                  ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                   'PUSH','IN_APP','SOCIAL_DM')),
  status          VARCHAR(20)   NOT NULL DEFAULT 'OPEN'
                                CHECK (status IN
                                  ('OPEN','PENDING','SNOOZED','RESOLVED','ARCHIVED')),
  priority        SMALLINT      NOT NULL DEFAULT 0,  -- 0=normal, 1=urgent, 2=critical
  subject         VARCHAR(255),
  assignee_id     UUID,                      -- agent user ID
  team_id         UUID,
  first_message_at TIMESTAMPTZ,
  last_message_at  TIMESTAMPTZ,
  resolved_at     TIMESTAMPTZ,
  snoozed_until   TIMESTAMPTZ,
  contact_waiting_since TIMESTAMPTZ,        -- for SLA first-response timer
  metadata_json   JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON conversations (tenant_id, project_id, status, last_message_at DESC);
CREATE INDEX ON conversations (tenant_id, project_id, contact_id, created_at DESC)
  WHERE contact_id IS NOT NULL;
CREATE INDEX ON conversations (tenant_id, project_id, assignee_id, status)
  WHERE assignee_id IS NOT NULL;
CREATE INDEX ON conversations (tenant_id, project_id, team_id, status)
  WHERE team_id IS NOT NULL;
-- SLA timer queries
CREATE INDEX ON conversations (contact_waiting_since)
  WHERE contact_waiting_since IS NOT NULL AND status = 'OPEN';
-- Snoozed wakeup sweep
CREATE INDEX ON conversations (snoozed_until)
  WHERE status = 'SNOOZED' AND snoozed_until IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE conversation_messages (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID          NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       UUID          NOT NULL,
  message_id      UUID,                      -- FK to messages table
  direction       VARCHAR(10)   NOT NULL
                                CHECK (direction IN ('INBOUND','OUTBOUND')),
  kind            VARCHAR(20)   NOT NULL DEFAULT 'MESSAGE'
                                CHECK (kind IN ('MESSAGE','NOTE','ACTIVITY','HANDOFF')),
  author_id       UUID,                      -- NULL = customer / system
  author_type     VARCHAR(20)   NOT NULL DEFAULT 'CONTACT'
                                CHECK (author_type IN ('CONTACT','AGENT','AI','SYSTEM')),
  body            TEXT,
  body_html       TEXT,
  attachments     JSONB,
  is_private      BOOLEAN       NOT NULL DEFAULT FALSE,  -- agent internal notes
  sent_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON conversation_messages (conversation_id, sent_at ASC);
CREATE INDEX ON conversation_messages (tenant_id, sent_at DESC);

-- ------------------------------------------------------------------ --
-- Status audit trail for compliance and SLA evidence.

CREATE TABLE conversation_status_log (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID        NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       UUID        NOT NULL,
  old_status      VARCHAR(20),
  new_status      VARCHAR(20) NOT NULL,
  changed_by_id   UUID,
  changed_by_type VARCHAR(20) NOT NULL DEFAULT 'AGENT',
  reason          VARCHAR(280),
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
) PARTITION BY RANGE (changed_at);

CREATE TABLE conversation_status_log_default
  PARTITION OF conversation_status_log DEFAULT;

CREATE INDEX ON conversation_status_log (tenant_id, conversation_id, changed_at DESC);
