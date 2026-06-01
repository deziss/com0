-- Per-agent capacity + availability workloads
CREATE TABLE IF NOT EXISTS agent_workload (
    user_id         UUID PRIMARY KEY,
    open_count      INT NOT NULL DEFAULT 0,
    last_assigned_at TIMESTAMPTZ
);

-- Per-conversation timestamps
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
