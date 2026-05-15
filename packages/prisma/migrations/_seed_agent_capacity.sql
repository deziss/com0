-- Per-agent capacity + availability for round-robin assignment.
--
-- Two surfaces:
--
--   • agent_availability  — operator presence (ONLINE / AWAY / OFFLINE)
--                            + their max concurrent conversations.
--                            Set by the dashboard; the assigner reads.
--
--   • agent_workload      — current open-conversation count per agent.
--                            Maintained by the conversation service on
--                            every assign/reassign/resolve.
--
-- We keep workload counts in a row instead of recomputing on every
-- query because the assigner runs on every inbound; doing a join +
-- aggregate per inbound burns Postgres at scale.

CREATE TABLE IF NOT EXISTS agent_availability (
    user_id         UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    state           TEXT NOT NULL DEFAULT 'OFFLINE'
                    CHECK (state IN ('ONLINE','AWAY','BUSY','OFFLINE')),
    -- Hard concurrency cap; assigner refuses new conversations past this.
    max_concurrent  INT NOT NULL DEFAULT 5,
    -- "Skills" — free-form tags the routing rule can require.
    skills          TEXT[] NOT NULL DEFAULT '{}',
    -- When the agent set the state explicitly (vs auto-flip from idle).
    state_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_availability_project_state_idx
    ON agent_availability (project_id, state);

CREATE TABLE IF NOT EXISTS agent_workload (
    user_id         UUID PRIMARY KEY REFERENCES agent_availability(user_id) ON DELETE CASCADE,
    open_count      INT NOT NULL DEFAULT 0,
    last_assigned_at TIMESTAMPTZ
);

-- Per-conversation timestamps so we can compute "average resolution
-- time per agent" without joining against the messages table.
CREATE TABLE IF NOT EXISTS agent_conversation_assignments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL,
    user_id         UUID NOT NULL,
    assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    unassigned_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS agent_conversation_assignments_user_idx
    ON agent_conversation_assignments (user_id, assigned_at DESC);
CREATE INDEX IF NOT EXISTS agent_conversation_assignments_conversation_idx
    ON agent_conversation_assignments (conversation_id);
