-- Per-agent cost guardrails.
--
-- An agent that's wired to a too-eager system prompt can burn $thousands
-- in tokens before anyone notices. Guardrails are the safety belt:
-- per-run cap (a single agent run can never exceed N micro-USD),
-- per-tenant-per-day cap (rolling 24h spend), and a soft-warning
-- threshold that fires a Slack/webhook alert before the hard cap.
--
-- The agent runtime checks these on every `agent.run.start` and on
-- each tool-call inside a run. Going over the per-run cap raises a
-- structured `AGENT_BUDGET_EXCEEDED` error visible to the caller; going
-- over the daily cap pauses *all* agent activity for the tenant until
-- the next UTC day.

CREATE TABLE IF NOT EXISTS agent_budgets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- null means the budget applies to every agent in the project.
    agent_id        UUID,
    -- Per-run hard cap; a single run that would exceed this is
    -- rejected before the next tool call.
    per_run_max_micros_usd BIGINT NOT NULL DEFAULT 50_000_000,
    -- Rolling 24h tenant cap. Hitting this pauses every agent.
    per_day_max_micros_usd BIGINT NOT NULL DEFAULT 5_000_000_000,
    -- Soft alert at this fraction of the daily cap.
    soft_alert_fraction NUMERIC(3, 2) NOT NULL DEFAULT 0.80,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, agent_id)
);

CREATE INDEX IF NOT EXISTS agent_budgets_project_idx
    ON agent_budgets (project_id, enabled);

-- Per-day rollups so the runtime can answer "have we crossed the
-- daily cap?" with a single point read.
CREATE TABLE IF NOT EXISTS agent_budget_usage (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    day             DATE NOT NULL,
    -- Total spend across all agents in this tenant for the day.
    spent_micros_usd BIGINT NOT NULL DEFAULT 0,
    -- Last-seen alert level so we don't fire the soft alert twice.
    last_alert      TEXT CHECK (last_alert IS NULL OR last_alert IN ('SOFT','HARD','PAUSED')),
    last_alerted_at TIMESTAMPTZ,
    PRIMARY KEY (tenant_id, project_id, day)
);
