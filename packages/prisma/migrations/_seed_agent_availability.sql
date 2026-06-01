-- Per-agent capacity + availability for round-robin assignment.
CREATE TABLE IF NOT EXISTS agent_availability (
  agent_id        UUID UNIQUE,
  user_id         UUID UNIQUE,
  tenant_id       UUID,
  project_id      UUID NOT NULL,
  status          TEXT NOT NULL DEFAULT 'OFFLINE',
  state           TEXT NOT NULL DEFAULT 'OFFLINE',
  status_message  TEXT,
  channel_mask    TEXT[] NOT NULL DEFAULT '{}',
  max_concurrent  INTEGER NOT NULL DEFAULT 5,
  active_count    INTEGER NOT NULL DEFAULT 0,
  last_active_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  status_set_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  skills          TEXT[] NOT NULL DEFAULT '{}',
  state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id)
);

CREATE OR REPLACE FUNCTION sync_agent_availability_fields()
RETURNS TRIGGER AS $$
BEGIN
  -- Sync agent_id and user_id
  IF NEW.agent_id IS NULL AND NEW.user_id IS NOT NULL THEN
    NEW.agent_id := NEW.user_id;
  ELSIF NEW.user_id IS NULL AND NEW.agent_id IS NOT NULL THEN
    NEW.user_id := NEW.agent_id;
  END IF;

  -- Sync status and state
  IF NEW.status IS NULL AND NEW.state IS NOT NULL THEN
    NEW.status := NEW.state;
  ELSIF NEW.state IS NULL AND NEW.status IS NOT NULL THEN
    NEW.state := NEW.status;
  END IF;

  -- Keep status/state in sync on update
  IF TG_OP = 'UPDATE' THEN
    IF NEW.status <> OLD.status AND NEW.state = OLD.state THEN
      NEW.state := NEW.status;
    ELSIF NEW.state <> OLD.state AND NEW.status = OLD.status THEN
      NEW.status := NEW.state;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_agent_fields ON agent_availability;
CREATE TRIGGER trg_sync_agent_fields
BEFORE INSERT OR UPDATE ON agent_availability
FOR EACH ROW EXECUTE FUNCTION sync_agent_availability_fields();

CREATE INDEX IF NOT EXISTS agent_availability_project_status_idx
  ON agent_availability(project_id, status) WHERE status != 'OFFLINE';

-- Agent skills (used for skill-based routing)
CREATE TABLE IF NOT EXISTS agent_assigned_skills (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID NOT NULL,
  project_id  UUID NOT NULL,
  skill       TEXT NOT NULL,
  level       INTEGER NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 5),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, project_id, skill)
);
CREATE INDEX IF NOT EXISTS agent_assigned_skills_project_skill_idx
  ON agent_assigned_skills(project_id, skill, level DESC);

-- Availability history log (for workforce management analytics)
CREATE TABLE IF NOT EXISTS agent_availability_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID NOT NULL,
  project_id  UUID NOT NULL,
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
) PARTITION BY RANGE (changed_at);
CREATE TABLE IF NOT EXISTS agent_availability_log_default PARTITION OF agent_availability_log DEFAULT;
CREATE INDEX IF NOT EXISTS aal_agent_changed_idx ON agent_availability_log(agent_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS aal_project_changed_idx ON agent_availability_log(project_id, changed_at DESC);

-- Conversation assignments (which agent owns which open conversation)
CREATE TABLE IF NOT EXISTS conversation_assignments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  conversation_id UUID NOT NULL,
  agent_id        UUID NOT NULL,
  assigned_by     UUID,
  channel         TEXT,
  assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  unassigned_at   TIMESTAMPTZ,
  unassign_reason TEXT,
  UNIQUE (conversation_id)
);
CREATE INDEX IF NOT EXISTS conv_assignments_agent_idx
  ON conversation_assignments(agent_id) WHERE unassigned_at IS NULL;
CREATE INDEX IF NOT EXISTS conv_assignments_project_idx ON conversation_assignments(project_id, assigned_at);
