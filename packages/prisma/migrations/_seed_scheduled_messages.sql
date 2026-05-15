-- Scheduled (future-dated) message jobs
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  channel         TEXT NOT NULL,
  to_address      TEXT NOT NULL,             -- phone, email, or contact ID
  contact_id      UUID,
  template_id     UUID,
  payload_json    JSONB NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  send_at         TIMESTAMPTZ NOT NULL,
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  status          TEXT NOT NULL DEFAULT 'SCHEDULED',
  recurrence_rule TEXT,                      -- iCal RRULE string (NULL = one-shot)
  next_send_at    TIMESTAMPTZ,               -- computed for recurring
  max_occurrences INTEGER,
  sent_count      INTEGER NOT NULL DEFAULT 0,
  message_id      UUID,                      -- populated after send
  cancelled_at    TIMESTAMPTZ,
  cancel_reason   TEXT,
  created_by      UUID NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sm_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','PUSH','IN_APP','RCS','VOICE')),
  CONSTRAINT sm_status_ck  CHECK (status IN (
    'SCHEDULED','SENDING','SENT','FAILED','CANCELLED','PAUSED'))
);
CREATE INDEX IF NOT EXISTS scheduled_messages_send_at_idx
  ON scheduled_messages(send_at) WHERE status = 'SCHEDULED';
CREATE INDEX IF NOT EXISTS scheduled_messages_project_idx ON scheduled_messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS scheduled_messages_next_send_idx
  ON scheduled_messages(next_send_at) WHERE status = 'SCHEDULED' AND recurrence_rule IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_messages_idempotency_ux
  ON scheduled_messages(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Execution history per scheduled message (recurring jobs append rows here)
CREATE TABLE IF NOT EXISTS scheduled_message_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scheduled_id    UUID NOT NULL REFERENCES scheduled_messages(id) ON DELETE CASCADE,
  occurrence_num  INTEGER NOT NULL,
  send_at         TIMESTAMPTZ NOT NULL,
  sent_at         TIMESTAMPTZ,
  message_id      UUID,
  status          TEXT NOT NULL,
  error_msg       TEXT,
  CONSTRAINT smr_status_ck CHECK (status IN ('SENT','FAILED','SKIPPED'))
);
CREATE INDEX IF NOT EXISTS smr_scheduled_idx ON scheduled_message_runs(scheduled_id, occurrence_num);
