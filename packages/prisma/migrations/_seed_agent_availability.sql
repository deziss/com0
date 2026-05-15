-- Support-agent availability / presence state
CREATE TABLE IF NOT EXISTS agent_availability (
  agent_id        UUID PRIMARY KEY,          -- user ID
  project_id      UUID NOT NULL,
  status          TEXT NOT NULL DEFAULT 'OFFLINE',
  status_message  TEXT,
  channel_mask    TEXT[] NOT NULL DEFAULT '{}',  -- channels the agent handles
  max_concurrent  INTEGER NOT NULL DEFAULT 5,
  active_count    INTEGER NOT NULL DEFAULT 0,
  last_active_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  status_set_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT aa_status_ck CHECK (status IN ('ONLINE','BUSY','AWAY','OFFLINE','DO_NOT_DISTURB'))
);
CREATE INDEX IF NOT EXISTS agent_availability_project_status_idx
  ON agent_availability(project_id, status) WHERE status != 'OFFLINE';

-- Agent skills (used for skill-based routing)
CREATE TABLE IF NOT EXISTS agent_skills (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID NOT NULL,
  project_id  UUID NOT NULL,
  skill       TEXT NOT NULL,
  level       INTEGER NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 5),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, project_id, skill)
);
CREATE INDEX IF NOT EXISTS agent_skills_project_skill_idx
  ON agent_skills(project_id, skill, level DESC);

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
  unassign_reason TEXT,                    -- RESOLVED | TRANSFERRED | TIMEOUT | MANUAL
  UNIQUE (conversation_id) -- only one active assignment per conversation (enforced by unassigned_at NULL)
);
CREATE INDEX IF NOT EXISTS conv_assignments_agent_idx
  ON conversation_assignments(agent_id) WHERE unassigned_at IS NULL;
CREATE INDEX IF NOT EXISTS conv_assignments_project_idx ON conversation_assignments(project_id, assigned_at);
