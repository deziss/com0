-- AI agent cost attribution by tool call.
--
-- agent-budgets enforces per-tenant spend caps; agent-runs records each
-- top-level execution. This module is the *fine-grained* layer:
-- per-tool-call cost within a run. When the dashboard renders "agent X
-- cost $4.27 yesterday", this is the table behind the bar chart.
--
-- We record both LLM costs (input tokens × price + output tokens × price
-- per model) and tool costs (RAG vector lookup, external API calls,
-- transcription, search). Costs are stored in millicents (1/1000 of a
-- cent) for precision — agent tools easily go below the cent threshold.

CREATE TABLE IF NOT EXISTS agent_tool_calls (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id        UUID NOT NULL,
    agent_run_id    UUID NOT NULL,
    -- 'LLM' (model invocation), 'TOOL' (function call), 'RAG' (vector
    -- search), 'TRANSCRIPTION' (STT), 'TTS' (text-to-speech),
    -- 'EXTERNAL_API' (custom integration).
    kind            TEXT NOT NULL CHECK (kind IN
        ('LLM','TOOL','RAG','TRANSCRIPTION','TTS','EXTERNAL_API')),
    -- For LLM: model id ('claude-opus-4-7', 'gpt-4.1'). For TOOL: function
    -- name. For RAG: collection id. For external: endpoint name.
    target          TEXT NOT NULL,
    -- For LLM only.
    input_tokens    INTEGER,
    output_tokens   INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    -- Cost in millicents (1/1000 of a USD cent). Lets us track $0.001
    -- queries without rounding to zero.
    cost_millicents BIGINT NOT NULL DEFAULT 0,
    latency_ms      INTEGER,
    -- 'OK' | 'ERROR' | 'TIMEOUT'.
    outcome         TEXT NOT NULL DEFAULT 'OK'
        CHECK (outcome IN ('OK','ERROR','TIMEOUT')),
    error_message   TEXT,
    -- Free-form metadata: tool args, RAG query, etc. Capped at 4KB.
    metadata        JSONB,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_tool_calls_run_idx
    ON agent_tool_calls (agent_run_id, occurred_at);
CREATE INDEX IF NOT EXISTS agent_tool_calls_agent_idx
    ON agent_tool_calls (agent_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS agent_tool_calls_tenant_idx
    ON agent_tool_calls (tenant_id, occurred_at DESC);

-- Daily attribution rollup per (agent, tool kind, target).
CREATE TABLE IF NOT EXISTS agent_cost_daily (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id        UUID NOT NULL,
    kind            TEXT NOT NULL,
    target          TEXT NOT NULL,
    day             DATE NOT NULL,
    calls           INTEGER NOT NULL DEFAULT 0,
    cost_millicents BIGINT NOT NULL DEFAULT 0,
    error_calls     INTEGER NOT NULL DEFAULT 0,
    avg_latency_ms  INTEGER,
    PRIMARY KEY (agent_id, kind, target, day)
);
