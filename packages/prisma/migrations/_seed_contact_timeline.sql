-- Cross-channel activity timeline per contact (append-only)
CREATE TABLE IF NOT EXISTS contact_timeline_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL,
  contact_id    UUID NOT NULL,
  event_type    TEXT NOT NULL,
  channel       TEXT,                       -- NULL for non-channel events
  message_id    UUID,
  conversation_id UUID,
  actor_type    TEXT NOT NULL DEFAULT 'SYSTEM',  -- SYSTEM | AGENT | CONTACT | AUTOMATION
  actor_id      UUID,
  summary       TEXT NOT NULL,              -- human-readable 1-liner
  metadata_json JSONB NOT NULL DEFAULT '{}',
  occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ctl_actor_ck CHECK (actor_type IN ('SYSTEM','AGENT','CONTACT','AUTOMATION'))
) PARTITION BY RANGE (occurred_at);
CREATE TABLE IF NOT EXISTS contact_timeline_events_default PARTITION OF contact_timeline_events DEFAULT;

CREATE INDEX IF NOT EXISTS ctl_contact_occurred_idx ON contact_timeline_events(contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ctl_project_occurred_idx ON contact_timeline_events(project_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ctl_event_type_idx        ON contact_timeline_events(event_type, occurred_at DESC);

-- Pinned / bookmarked timeline events (agents can highlight key moments)
CREATE TABLE IF NOT EXISTS contact_timeline_pins (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    UUID NOT NULL REFERENCES contact_timeline_events(id) ON DELETE CASCADE,
  pinned_by   UUID NOT NULL,               -- agent user ID
  note        TEXT,
  pinned_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, pinned_by)
);
CREATE INDEX IF NOT EXISTS ctl_pins_event_idx ON contact_timeline_pins(event_id);
