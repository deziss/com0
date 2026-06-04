-- Cascade rule sets (omnichannel notification policies)
CREATE TABLE IF NOT EXISTS cascade_rule_sets (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  is_default  BOOLEAN NOT NULL DEFAULT false,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cascade_rule_sets_project_default_ux
  ON cascade_rule_sets(project_id) WHERE is_default = true AND is_active = true;
CREATE INDEX IF NOT EXISTS cascade_rule_sets_project_idx ON cascade_rule_sets(project_id);

-- Ordered steps within a cascade rule set
CREATE TABLE IF NOT EXISTS cascade_steps (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_set_id       UUID NOT NULL REFERENCES cascade_rule_sets(id) ON DELETE CASCADE,
  step_order        INTEGER NOT NULL,
  channel           TEXT NOT NULL,
  template_id       UUID,
  delay_seconds     INTEGER NOT NULL DEFAULT 0,
  stop_on_read      BOOLEAN NOT NULL DEFAULT true,
  stop_on_delivered BOOLEAN NOT NULL DEFAULT false,
  condition_json    JSONB NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cascade_step_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','PUSH','IN_APP','RCS','VOICE')),
  UNIQUE (rule_set_id, step_order)
);

-- Contact notification preferences (channel opt-in/out + quiet hours + frequency caps)
CREATE TABLE IF NOT EXISTS contact_notification_preferences (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id           UUID NOT NULL,
  contact_id           UUID NOT NULL,
  channel              TEXT NOT NULL,
  opt_in               BOOLEAN NOT NULL DEFAULT true,
  opt_in_at            TIMESTAMPTZ,
  opt_out_at           TIMESTAMPTZ,
  quiet_hours_start    TIME,
  quiet_hours_end      TIME,
  frequency_cap_per_day INTEGER,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cnp_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','PUSH','IN_APP','RCS','VOICE')),
  UNIQUE (project_id, contact_id, channel)
);
CREATE INDEX IF NOT EXISTS cnp_contact_idx  ON contact_notification_preferences(contact_id);
CREATE INDEX IF NOT EXISTS cnp_project_idx  ON contact_notification_preferences(project_id);

-- Top-level cascade execution (one per notification event + contact)
CREATE TABLE IF NOT EXISTS cascade_executions (
  id             UUID DEFAULT gen_random_uuid(),
  project_id     UUID NOT NULL,
  rule_set_id    UUID NOT NULL,
  contact_id     UUID NOT NULL,
  trigger_event  TEXT NOT NULL,
  payload_json   JSONB NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'RUNNING',
  steps_sent     INTEGER NOT NULL DEFAULT 0,
  stopped_reason TEXT,
  started_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at   TIMESTAMPTZ,
  CONSTRAINT cascade_exec_status_ck CHECK (status IN (
    'RUNNING','COMPLETED','ABORTED','FAILED')),
  PRIMARY KEY (id, started_at)
) PARTITION BY RANGE (started_at);
CREATE TABLE IF NOT EXISTS cascade_executions_default PARTITION OF cascade_executions DEFAULT;
CREATE INDEX IF NOT EXISTS cascade_exec_project_contact_idx
  ON cascade_executions(project_id, contact_id, started_at);

-- Per-step execution rows within a cascade
CREATE TABLE IF NOT EXISTS cascade_step_executions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID NOT NULL, -- references cascade_executions(id) logically
  step_id      UUID NOT NULL,
  channel      TEXT NOT NULL,
  message_id   UUID,
  status       TEXT NOT NULL,
  skip_reason  TEXT,
  sent_at      TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cascade_step_exec_status_ck CHECK (status IN (
    'PENDING','SENT','SKIPPED','FAILED'))
);
CREATE INDEX IF NOT EXISTS cascade_step_exec_exec_idx ON cascade_step_executions(execution_id);
