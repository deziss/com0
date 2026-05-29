-- AI deflection metrics — how many conversations the agent resolved on its
-- own vs. handed off to a human.
--
-- "Deflection rate" is the headline metric leadership cares about: every
-- conversation that resolves without a human is a real cost savings. We
-- track it per (tenant, project, agent_id) with daily buckets so the
-- dashboard renders a trend chart and the CS team can A/B prompt changes
-- against measurable lift.
--
-- A conversation goes through one of four terminal states for deflection
-- accounting:
--   AUTO_RESOLVED  — agent answered, customer didn't reply within window
--   HANDED_OFF     — agent escalated (low confidence / explicit request)
--   ABANDONED      — customer dropped off mid-conversation
--   NOT_HANDLED    — never reached the agent (matched a different rule)
--
-- Each conversation contributes exactly one row to `deflection_events`.
-- The daily rollup `deflection_daily` is maintained by a sweep so the
-- chart query doesn't scan millions of events.

CREATE TABLE IF NOT EXISTS deflection_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    agent_id        UUID,                      -- null when NOT_HANDLED
    channel         TEXT NOT NULL,
    outcome         TEXT NOT NULL CHECK (outcome IN
        ('AUTO_RESOLVED','HANDED_OFF','ABANDONED','NOT_HANDLED')),
    handoff_reason  TEXT,                      -- 'LOW_CONFIDENCE','USER_REQUEST','GUARDRAIL','TIMEOUT'
    -- Latency from first inbound message to terminal state.
    handle_time_ms  INTEGER,
    -- Number of agent-generated turns before terminal state.
    agent_turns     INTEGER NOT NULL DEFAULT 0,
    cost_cents      INTEGER NOT NULL DEFAULT 0,
    -- Tag the message id that triggered handoff/resolution so the trace
    -- view can deep-link back to the conversation pane.
    terminal_message_id UUID,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id)
);

CREATE INDEX IF NOT EXISTS deflection_events_tenant_idx
    ON deflection_events (tenant_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS deflection_events_agent_idx
    ON deflection_events (agent_id, recorded_at DESC) WHERE agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS deflection_daily (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id        UUID,
    day             DATE NOT NULL,
    auto_resolved   INTEGER NOT NULL DEFAULT 0,
    handed_off      INTEGER NOT NULL DEFAULT 0,
    abandoned       INTEGER NOT NULL DEFAULT 0,
    total_handled   INTEGER NOT NULL DEFAULT 0,
    cost_cents      INTEGER NOT NULL DEFAULT 0,
    avg_handle_time_ms INTEGER,
    PRIMARY KEY (tenant_id, project_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), day)
);
