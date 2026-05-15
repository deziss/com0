-- IVR flow engine — state-machine definitions for voice calls.
--
-- An IVR flow is a directed graph of steps (play, gather DTMF, transfer,
-- record, ai-agent, webhook) that the voice dispatcher walks for each call.
-- Flows are stored as JSON DSL — versioned so live calls always run the
-- version they started on, even if an admin edits the flow mid-call.
--
-- Why JSON DSL (not a visual-builder-only format): customers can author
-- flows via API, via dashboard React-Flow editor, or via Twilio TwiML
-- import. All three converge on the same canonical JSON, which the Go IVR
-- runtime parses and executes.
--
-- Why a separate "session" table: each in-progress call has its own
-- short-lived state (current node, gathered digits, variables). The
-- dispatcher upserts session rows on every transition; we sweep completed
-- sessions to a cheaper archive after 30d.

CREATE TABLE IF NOT EXISTS ivr_flows (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Current published version id. Null until first publish.
    published_version_id UUID,
    -- Default fallback flow (used when no number-specific assignment).
    is_default      BOOLEAN NOT NULL DEFAULT FALSE,
    tags            TEXT[] NOT NULL DEFAULT '{}',
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, project_id, name)
);
CREATE INDEX IF NOT EXISTS ivr_flows_default_idx
    ON ivr_flows (tenant_id, project_id)
    WHERE is_default = TRUE;

CREATE TABLE IF NOT EXISTS ivr_flow_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    flow_id         UUID NOT NULL REFERENCES ivr_flows(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    -- 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
    -- Canonical JSON DSL. Shape (excerpt):
    --   { "start": "welcome",
    --     "nodes": {
    --       "welcome": { "type":"say","text":"Hello","next":"menu" },
    --       "menu":    { "type":"gather","digits":1,"prompt":"...",
    --                    "branches":{"1":"sales","2":"support","_default":"hangup"}},
    --       ...
    --     } }
    definition      JSONB NOT NULL,
    -- Optional eval test cases (replayed against versions for regression).
    test_cases      JSONB NOT NULL DEFAULT '[]',
    notes           TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at    TIMESTAMPTZ,
    UNIQUE (flow_id, version)
);
CREATE INDEX IF NOT EXISTS ivr_flow_versions_pub_idx
    ON ivr_flow_versions (flow_id, status, version DESC);

-- Number → flow binding. When a call hits a number we look up the flow it's
-- bound to (falling back to the project default if none).
CREATE TABLE IF NOT EXISTS ivr_number_bindings (
    sender_id       UUID PRIMARY KEY,
    tenant_id       UUID NOT NULL,
    flow_id         UUID NOT NULL REFERENCES ivr_flows(id) ON DELETE CASCADE,
    bound_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ivr_number_bindings_flow_idx
    ON ivr_number_bindings (flow_id);

-- Per-call execution state. Dispatcher writes on every transition. We keep
-- a record-of-event (steps[] array) so debugging a confusing call doesn't
-- require regenerating the trace from logs.
CREATE TABLE IF NOT EXISTS ivr_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    flow_id         UUID NOT NULL REFERENCES ivr_flows(id) ON DELETE CASCADE,
    flow_version_id UUID NOT NULL REFERENCES ivr_flow_versions(id) ON DELETE CASCADE,
    call_id         TEXT NOT NULL,         -- provider call SID
    from_number     TEXT,
    to_number       TEXT,
    -- 'ACTIVE' | 'COMPLETED' | 'FAILED' | 'TRANSFERRED' | 'HANGUP'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','COMPLETED','FAILED','TRANSFERRED','HANGUP')),
    current_node    TEXT,
    -- Variables collected so far (gather results, ASR transcripts, KB lookups).
    variables       JSONB NOT NULL DEFAULT '{}',
    -- Step log (append-only within the session).
    steps           JSONB NOT NULL DEFAULT '[]',
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_step_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    UNIQUE (call_id)
);
CREATE INDEX IF NOT EXISTS ivr_sessions_active_idx
    ON ivr_sessions (status, last_step_at)
    WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS ivr_sessions_sweep_idx
    ON ivr_sessions (completed_at)
    WHERE completed_at IS NOT NULL;
