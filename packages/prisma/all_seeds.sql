CREATE TABLE IF NOT EXISTS ab_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  project_id UUID,
  variant_id UUID REFERENCES ab_variants(id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ DEFAULT now(),
  outcomes JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- A/B (and multivariate) experiment engine.
--
-- Every campaign can have an experiment attached. Variants hold different
-- template versions (or subject lines, send-time buckets, channel cascade
-- orders). Traffic is split by an enrollment worker that hashes
-- contact_id % 100 into buckets. Results (open, click, convert, unsubscribe)
-- stream in from the messaging + email-tracking pipes.
--
-- Winner selection uses a Bayesian Beta-Binomial model: once one variant
-- reaches posterior_win_probability >= win_threshold (default 0.95), the
-- experiment auto-promotes that variant as the default and stops enrolling
-- new contacts into losing arms.

CREATE TABLE IF NOT EXISTS ab_experiments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Channel this experiment lives on (email, sms, whatsapp, push, in_app).
    channel         TEXT NOT NULL,
    -- 'DRAFT' | 'RUNNING' | 'PAUSED' | 'CONCLUDED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','RUNNING','PAUSED','CONCLUDED','ARCHIVED')),
    -- Primary metric used to pick a winner.
    primary_metric  TEXT NOT NULL DEFAULT 'click_rate'
        CHECK (primary_metric IN
            ('open_rate','click_rate','conversion_rate','unsubscribe_rate',
             'reply_rate','revenue_per_message')),
    -- Bayesian win threshold (0.0–1.0). Default 0.95.
    win_threshold   NUMERIC(4,3) NOT NULL DEFAULT 0.950,
    -- Minimum sample per variant before we allow auto-conclude.
    min_sample      INTEGER NOT NULL DEFAULT 100,
    -- % of audience enrolled (rest go to control / no-experiment path).
    traffic_pct     NUMERIC(5,2) NOT NULL DEFAULT 100.00,
    -- ISO-8601 window.
    started_at      TIMESTAMPTZ,
    concluded_at    TIMESTAMPTZ,
    winner_variant_id UUID,          -- FK set on conclusion; circular, added below
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ab_experiments_tenant_status_idx
    ON ab_experiments (tenant_id, project_id, status);

CREATE TABLE IF NOT EXISTS ab_variants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id   UUID NOT NULL REFERENCES ab_experiments(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- Which template version / content this variant sends.
    template_id     UUID,
    -- Traffic share within enrolled pool. All variants must sum to 100.
    traffic_share   NUMERIC(5,2) NOT NULL DEFAULT 50.00,
    -- Control arm flag (the "existing" version, measured but not A/B'd).
    is_control      BOOLEAN NOT NULL DEFAULT FALSE,
    -- Counters updated by the results ingestion worker.
    sends           BIGINT NOT NULL DEFAULT 0,
    deliveries      BIGINT NOT NULL DEFAULT 0,
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    conversions     BIGINT NOT NULL DEFAULT 0,
    unsubscribes    BIGINT NOT NULL DEFAULT 0,
    revenue_cents   BIGINT NOT NULL DEFAULT 0,
    -- Bayesian posterior win probability (recomputed after each batch).
    win_probability NUMERIC(6,5),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ab_variants_experiment_idx
    ON ab_variants (experiment_id);

-- Enrollment: which contact was placed in which variant for which experiment.
-- Used to deduplicate re-enrollments and for cohort analysis.
CREATE TABLE IF NOT EXISTS ab_enrollments (
    experiment_id   UUID NOT NULL REFERENCES ab_experiments(id) ON DELETE CASCADE,
    variant_id      UUID NOT NULL REFERENCES ab_variants(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    enrolled_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (experiment_id, contact_id)
);
CREATE INDEX IF NOT EXISTS ab_enrollments_variant_idx
    ON ab_enrollments (variant_id);

DO $$
BEGIN
    BEGIN
        ALTER TABLE ab_experiments
            ADD CONSTRAINT fk_ab_winner_variant
            FOREIGN KEY (winner_variant_id) REFERENCES ab_variants(id)
            DEFERRABLE INITIALLY DEFERRED;
    EXCEPTION
        WHEN duplicate_object THEN
            NULL;
    END;
END
$$;
-- A/B experiment results analyzer.
--
-- `ab-experiments` owns the experiment definition + assignment table.
-- This module is the *analysis* layer: rolled-up per-variant outcomes,
-- Bayesian probability-to-be-best, and the persisted "this variant won"
-- declarations the marketing team uses.
--
-- We don't run frequentist t-tests — at the scale of a campaign with
-- a few thousand recipients, Bayesian beta-binomial gives the user a
-- useful "73% probability variant B beats A" answer with no minimum-
-- sample-size gymnastics.

CREATE TABLE IF NOT EXISTS ab_result_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    experiment_id   UUID NOT NULL,
    -- Outcome metric — the column in `ab_assignments` we're rolling up.
    -- Common values: 'clicked','converted','replied'.
    metric_key      TEXT NOT NULL,
    window_start    TIMESTAMPTZ NOT NULL,
    window_end      TIMESTAMPTZ NOT NULL,
    -- 'QUEUED','RUNNING','COMPLETED','FAILED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED')),
    total_assignments INTEGER NOT NULL DEFAULT 0,
    -- The winning variant id, set when the run completes.
    winner_variant_id UUID,
    winner_prob_best DOUBLE PRECISION,
    -- Free-form caveats — "sample too small", "control had unusual
    -- traffic from a single segment", etc.
    notes           TEXT,
    triggered_by    UUID,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ab_result_runs_experiment_idx
    ON ab_result_runs (experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ab_result_runs_state_idx
    ON ab_result_runs (state, created_at) WHERE state IN ('QUEUED','RUNNING');

-- Per-variant outcome rows attached to a run.
CREATE TABLE IF NOT EXISTS ab_variant_results (
    run_id          UUID NOT NULL REFERENCES ab_result_runs(id) ON DELETE CASCADE,
    variant_id      UUID NOT NULL,
    label           TEXT,
    assignments     INTEGER NOT NULL DEFAULT 0,
    successes       INTEGER NOT NULL DEFAULT 0,
    conversion_rate DOUBLE PRECISION,
    -- Bayesian P(this variant is best across all variants).
    prob_best       DOUBLE PRECISION,
    -- 95% credible interval for the conversion rate.
    ci_low          DOUBLE PRECISION,
    ci_high         DOUBLE PRECISION,
    -- Relative lift vs. the variant flagged as control. NULL on control.
    lift_pct        DOUBLE PRECISION,
    is_control      BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (run_id, variant_id)
);
CREATE TABLE IF NOT EXISTS agent_availability_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  project_id UUID,
  agent_id UUID,
  from_status VARCHAR(50),
  to_status VARCHAR(50),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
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
-- Agent eval reports.
--
-- The AI plane's eval runner returns a Report (see
-- services/ai-agents/app/evals/report.py); the control plane persists
-- one row per run here. Datasets themselves live in a separate table
-- (`agent_eval_datasets`) so a single dataset can drive many reports.
--
-- Row-level retention is the platform default — there's no PII in a
-- report row beyond agent + dataset identifiers.

CREATE TABLE IF NOT EXISTS agent_eval_datasets (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  agent_id          UUID,
  slug              VARCHAR(120)  NOT NULL,
  name              VARCHAR(200)  NOT NULL,
  description       TEXT,
  version           INT           NOT NULL DEFAULT 1,
  fingerprint       VARCHAR(64)   NOT NULL,
  cases_json        JSONB         NOT NULL,
  created_by        UUID,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  -- One slug per project. Editors POST `version` bumps under the same
  -- slug so the history is preserved as audit_events.
  UNIQUE (project_id, slug, version)
);

CREATE INDEX IF NOT EXISTS agent_eval_datasets_project_idx
  ON agent_eval_datasets (project_id, slug, version DESC);

CREATE TABLE IF NOT EXISTS agent_eval_reports (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  agent_id          UUID          NOT NULL,
  -- Snapshot pointers — the dataset row may still mutate, but we keep
  -- the fingerprint so we know exactly what was scored.
  dataset_id        UUID          NOT NULL REFERENCES agent_eval_datasets(id) ON DELETE CASCADE,
  dataset_version   INT           NOT NULL,
  dataset_fingerprint VARCHAR(64) NOT NULL,
  -- Agent version + prompt hash captured by the runtime. The PR bot
  -- diffs two reports filtered to the same dataset_fingerprint and
  -- different agent_fingerprints.
  agent_fingerprint VARCHAR(64)   NOT NULL,
  -- Aggregate verdict counters denormalised for the dashboard listing.
  pass_count        INT           NOT NULL,
  fail_count        INT           NOT NULL,
  flag_count        INT           NOT NULL,
  pass_rate         NUMERIC(5,4)  NOT NULL,
  early_stopped     BOOLEAN       NOT NULL DEFAULT FALSE,
  -- Full report (per-case verdicts + reasons + latencies) so the
  -- detail view doesn't need a second round-trip. Kept JSONB so we
  -- can index on payload fields if needed later.
  report_json       JSONB         NOT NULL,
  -- Diff against a baseline report (only set when triggered from a PR).
  baseline_report_id UUID         REFERENCES agent_eval_reports(id),
  delta_json        JSONB,
  triggered_by      VARCHAR(40)   NOT NULL DEFAULT 'manual',
  triggered_by_id   UUID,
  generated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  duration_ms       INT
);

CREATE INDEX IF NOT EXISTS agent_eval_reports_agent_idx
  ON agent_eval_reports (agent_id, generated_at DESC);
CREATE INDEX IF NOT EXISTS agent_eval_reports_baseline_idx
  ON agent_eval_reports (baseline_report_id)
  WHERE baseline_report_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_eval_reports_regression_idx
  ON agent_eval_reports (project_id, generated_at DESC)
  WHERE fail_count > 0;
-- AI agent eval suite — versioned regression tests.
--
-- An agent is essentially a prompt + tools + KB. Any change to those
-- can silently regress behavior — the agent now answers a billing
-- question wrong, or hallucinates a tool call that broke last week.
-- Eval suites are how we keep that from shipping.
--
-- Model:
--
--   • EvalSuite     — a named bundle of cases, scoped to one AIAgent.
--   • EvalCase      — one prompt + scoring rubric.
--   • EvalRun       — a run of the suite at a particular agent version,
--                     produces one EvalCaseResult per case.
--   • EvalCaseResult — pass/fail/score per case, with the model output
--                     and any tool calls captured for replay.

CREATE TABLE IF NOT EXISTS agent_eval_suites (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id        UUID NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    threshold       NUMERIC(4, 3) NOT NULL DEFAULT 0.800,    -- minimum pass-rate to call the run green
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_eval_suites_agent_idx
    ON agent_eval_suites (agent_id);

CREATE TABLE IF NOT EXISTS agent_eval_cases (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    suite_id        UUID NOT NULL REFERENCES agent_eval_suites(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    input_json      JSONB NOT NULL,           -- { messages: [...] } or { input: "..." }
    rubric_json     JSONB NOT NULL,           -- { mustContain: [...], mustNotContain: [...], toolCallEquals: [...] }
    weight          NUMERIC(4, 3) NOT NULL DEFAULT 1.000,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_eval_cases_suite_idx
    ON agent_eval_cases (suite_id);

CREATE TABLE IF NOT EXISTS agent_eval_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    suite_id        UUID NOT NULL REFERENCES agent_eval_suites(id) ON DELETE CASCADE,
    agent_version   TEXT NOT NULL,            -- prompt hash + tool list hash; what we replayed against
    triggered_by    TEXT NOT NULL,            -- "manual" | "ci" | "pr-check"
    pull_request    TEXT,                     -- e.g. "anthropics/com0#1234"
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','PASSED','FAILED','ERRORED')),
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    pass_rate       NUMERIC(4, 3),
    score           NUMERIC(4, 3),
    summary_json    JSONB
);

CREATE INDEX IF NOT EXISTS agent_eval_runs_suite_idx
    ON agent_eval_runs (suite_id, started_at DESC);

CREATE TABLE IF NOT EXISTS agent_eval_case_results (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id          UUID NOT NULL REFERENCES agent_eval_runs(id) ON DELETE CASCADE,
    case_id         UUID NOT NULL REFERENCES agent_eval_cases(id) ON DELETE CASCADE,
    passed          BOOLEAN NOT NULL,
    score           NUMERIC(4, 3) NOT NULL,
    output_json     JSONB,                    -- agent output + tool call trace
    rubric_diff     JSONB,                    -- which expectations matched / missed
    duration_ms     INT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_eval_case_results_run_idx
    ON agent_eval_case_results (run_id);
-- Agent reasoning graphs.
--
-- Each agent can optionally carry a LangGraph-style state graph JSON that
-- overrides the default ``input_guard → model → output_guard`` topology
-- the runtime ships with. The visual editor in the dashboard
-- (apps/dashboard/components/workflow/agent-graph-canvas.tsx) edits and
-- saves rows into this column via PATCH /v1/.../agents/:id/graph.
--
-- The shape is intentionally tiny — every field below maps 1:1 to the
-- in-memory StateGraph in services/ai-agents/app/agents/graph/state_graph.py
-- so the JSON can be replayed deterministically:
--
--   {
--     "entryPoint": "input_guard",
--     "nodes": [
--       {"id": "input_guard", "kind": "input_guard"},
--       {"id": "rag",         "kind": "rag"},
--       {"id": "model",       "kind": "llm",
--        "config": {"max_tokens": 4096}},
--       {"id": "output_guard","kind": "output_guard"}
--     ],
--     "edges": [
--       {"source": "input_guard", "target": "rag"},
--       {"source": "rag",         "target": "model"},
--       {"source": "model",       "branches": {"tool": "model",
--                                              "final": "output_guard"}},
--       {"source": "output_guard","target": "__end__"}
--     ],
--     "updatedAt": "2026-05-17T00:00:00Z"
--   }
--
-- The column is nullable; a NULL means "use the default graph baked
-- into the runtime". That keeps existing agents working unchanged when
-- this migration lands.

ALTER TABLE ai_agents
  ADD COLUMN IF NOT EXISTS graph_json JSONB;

-- Lookup index: dashboards filter agents by whether they've been
-- customised vs left at default, and the eval suite wants to fingerprint
-- the graph for regression detection. Partial — most agents won't have
-- a custom graph in early adoption.
CREATE INDEX IF NOT EXISTS ix_ai_agents_graph_set
  ON ai_agents ((graph_json IS NOT NULL))
  WHERE deleted_at IS NULL;
-- AI agent skill marketplace.
--
-- prompt-library stores reusable prompts; this is the *callable*
-- catalog. A "skill" is a named tool the agent can invoke: web search,
-- internal-only RAG over the tenant's KB, OpenAPI-bound REST call,
-- custom MCP tool, or a built-in helper (lookup contact, send message,
-- escalate).
--
-- Skills are publishable: a tenant builds a skill, the platform team
-- can promote it to the global catalog. Installed skills are bound to
-- specific agents with per-install policy (rate limits, allowed scopes).

CREATE TABLE IF NOT EXISTS agent_skills (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL tenant = global catalog (vetted, ships with platform).
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL,
    description     TEXT NOT NULL,
    -- 'BUILTIN' (platform code), 'OPENAPI' (REST tool from a spec),
    -- 'MCP' (external Model Context Protocol server),
    -- 'WEB_SEARCH', 'RAG', 'TENANT_TOOL' (custom function).
    kind            TEXT NOT NULL CHECK (kind IN ('BUILTIN','OPENAPI','MCP','WEB_SEARCH','RAG','TENANT_TOOL')),
    -- JSON Schema describing the tool input arguments. Used by the
    -- runtime to enforce LLM-emitted args.
    input_schema    JSONB NOT NULL,
    output_schema   JSONB,
    -- For OPENAPI: { specRef, operationId }. For MCP: { serverUrl, toolName }.
    -- For WEB_SEARCH: { engine }. For RAG: { collectionId }.
    config          JSONB NOT NULL DEFAULT '{}',
    -- Visibility in the marketplace.
    visibility      TEXT NOT NULL DEFAULT 'PRIVATE'
        CHECK (visibility IN ('PRIVATE','TENANT','GLOBAL_PENDING','GLOBAL')),
    -- Semver-style; bump on breaking schema changes.
    version         TEXT NOT NULL DEFAULT '1.0.0',
    -- Approximate cost per invocation in millicents. Drives the
    -- agent-cost-attribution dashboard.
    avg_cost_millicents BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS agent_skills_visibility_idx
    ON agent_skills (visibility) WHERE visibility IN ('GLOBAL','TENANT');
CREATE INDEX IF NOT EXISTS agent_skills_tenant_idx
    ON agent_skills (tenant_id) WHERE tenant_id IS NOT NULL;

-- Installations: which skills are wired to which agent.
CREATE TABLE IF NOT EXISTS agent_skill_installs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    agent_id        UUID NOT NULL,
    skill_id        UUID NOT NULL REFERENCES agent_skills(id) ON DELETE CASCADE,
    -- Per-install policy: rate limits, allowed call args (regex on a
    -- field), max cost per agent-run.
    policy          JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    installed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    installed_by    UUID,
    UNIQUE (agent_id, skill_id)
);

CREATE INDEX IF NOT EXISTS agent_skill_installs_agent_idx
    ON agent_skill_installs (agent_id, enabled);

-- Usage counters per (install, day) — drives the per-skill cost +
-- success-rate tile on the agent dashboard.
CREATE TABLE IF NOT EXISTS agent_skill_usage_daily (
    install_id      UUID NOT NULL REFERENCES agent_skill_installs(id) ON DELETE CASCADE,
    day             DATE NOT NULL,
    invocations     INTEGER NOT NULL DEFAULT 0,
    errors          INTEGER NOT NULL DEFAULT 0,
    cost_millicents BIGINT NOT NULL DEFAULT 0,
    avg_latency_ms  INTEGER,
    PRIMARY KEY (install_id, day)
);
-- AI agents: config + runtime tables.
--
-- ai_agents: what an agent IS (model, system prompt, tools, KB refs).
-- agent_versions: immutable config snapshots; active_version_id points at live.
-- agent_runs: one row per invocation — status filled in by AI plane via Kafka.
-- agent_run_steps: individual LLM turns + tool calls within a run.

CREATE TABLE IF NOT EXISTS ai_agents (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  description       TEXT,
  model             VARCHAR(80)   NOT NULL DEFAULT 'claude-sonnet-4-6',
  system_prompt     TEXT,
  allowed_tools     TEXT[]        NOT NULL DEFAULT '{}',
  guardrail_json    JSONB         NOT NULL DEFAULT '{}',
  graph_json        JSONB,
  active_version_id UUID,
  enabled           BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ai_agents_tenant_project_idx ON ai_agents (tenant_id, project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ai_agents_tenant_project_enabled_idx ON ai_agents (tenant_id, project_id, enabled) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_versions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID        NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
  version     INT         NOT NULL,
  config_json JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 
        FROM information_schema.table_constraints 
        WHERE constraint_name = 'fk_agent_active_version' 
          AND table_name = 'ai_agents'
    ) THEN
        ALTER TABLE ai_agents
          ADD CONSTRAINT fk_agent_active_version
            FOREIGN KEY (active_version_id)
            REFERENCES agent_versions(id)
            DEFERRABLE INITIALLY DEFERRED;
    END IF;
END
$$;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_runs (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID        NOT NULL,
  project_id       UUID        NOT NULL,
  agent_id         UUID        NOT NULL,
  agent_version_id UUID,
  conversation_id  UUID,
  trigger_source   VARCHAR(40) NOT NULL DEFAULT 'api',
  trigger_json     JSONB       NOT NULL DEFAULT '{}',
  status           VARCHAR(20) NOT NULL DEFAULT 'RUNNING'
                               CHECK (status IN
                                 ('RUNNING','AWAITING_HUMAN','COMPLETED','FAILED')),
  error_message    TEXT,
  tokens_used      INT,
  cost_usd         NUMERIC(10,6),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS agent_runs_tenant_project_started_idx ON agent_runs (tenant_id, project_id, started_at DESC);
-- Quota check: count runs per tenant in a sliding window
CREATE INDEX IF NOT EXISTS agent_runs_tenant_started_idx ON agent_runs (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS agent_runs_agent_started_idx ON agent_runs (agent_id, started_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_run_steps (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       UUID        NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  index        INT         NOT NULL,
  kind         VARCHAR(40) NOT NULL,
  input_json   JSONB       NOT NULL DEFAULT '{}',
  output_json  JSONB,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  UNIQUE (run_id, index)
);

CREATE INDEX IF NOT EXISTS agent_run_steps_run_index_idx ON agent_run_steps (run_id, index ASC);
-- API changelog + breaking-change tracker.
--
-- Enterprise buyers want assurance about API stability. We publish a
-- machine-readable changelog that covers:
--
--   • New endpoints / fields (ADDITIVE — safe for existing clients)
--   • Changed semantics (BEHAVIORAL — caution warranted)
--   • Removed / renamed endpoints or fields (BREAKING — clients must update)
--   • Deprecations (DEPRECATION — removed in a future version)
--
-- The changelog is the source of truth for the public docs site and for
-- the "breaking changes" email digest we send to webhook-subscribed
-- tenants before a breaking change goes live.
--
-- Two tables: api_versions (one row per API version) + api_changelog_entries
-- (individual changes). The "current version" is the highest api_versions
-- row with status='GA'.

CREATE TABLE IF NOT EXISTS api_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version         TEXT NOT NULL UNIQUE,   -- e.g. '2024-05-01'
    -- 'BETA' | 'GA' | 'DEPRECATED' | 'SUNSET'
    status          TEXT NOT NULL DEFAULT 'BETA'
        CHECK (status IN ('BETA','GA','DEPRECATED','SUNSET')),
    -- When the version was promoted to GA.
    ga_at           TIMESTAMPTZ,
    -- When DEPRECATED status was set; sunset_at is when we stop accepting it.
    deprecated_at   TIMESTAMPTZ,
    sunset_at       TIMESTAMPTZ,
    release_notes   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_changelog_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version         TEXT NOT NULL REFERENCES api_versions(version) ON DELETE CASCADE,
    -- 'ADDITIVE' | 'BEHAVIORAL' | 'BREAKING' | 'DEPRECATION' | 'SECURITY'
    change_type     TEXT NOT NULL CHECK (change_type IN
        ('ADDITIVE','BEHAVIORAL','BREAKING','DEPRECATION','SECURITY')),
    -- HTTP method + path pattern affected. Null for global changes.
    method          TEXT,
    path            TEXT,
    -- Human-readable title + description (rendered in the docs changelog).
    title           TEXT NOT NULL,
    description     TEXT,
    -- Migration instructions for affected clients.
    migration_guide TEXT,
    -- For BREAKING / DEPRECATION: which version removes the old behaviour.
    removed_in      TEXT,
    -- Whether this entry has been sent in the customer notification digest.
    notified_at     TIMESTAMPTZ,
    -- Tags for filtering in the docs site ('billing','messaging','ai', etc.)
    tags            TEXT[] NOT NULL DEFAULT '{}',
    published       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_changelog_version_idx
    ON api_changelog_entries (version, published, created_at DESC);
CREATE INDEX IF NOT EXISTS api_changelog_breaking_idx
    ON api_changelog_entries (change_type, published, notified_at NULLS FIRST)
    WHERE change_type IN ('BREAKING','DEPRECATION');
-- API key activity log.
--
-- One row per API request bucket — we don't write a row per request
-- (way too hot), we aggregate at minute granularity per (key, ip) so
-- a busy key generates ~1440 rows/day instead of millions.
--
-- The bucket counter is incremented by the gateway on every request
-- via INSERT ... ON CONFLICT, which keeps the write path single-row
-- atomic.
--
-- Retention is 90 days; older rows roll into a daily summary that
-- lives on the api_keys row itself (`stats_json`).

CREATE TABLE IF NOT EXISTS apikey_activity_buckets (
    api_key_id      UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    -- Minute-truncated UTC timestamp.
    bucket_at       TIMESTAMPTZ NOT NULL,
    ip              INET,
    country_code    TEXT,
    user_agent      TEXT,
    -- Counters for the bucket.
    request_count   BIGINT NOT NULL DEFAULT 0,
    error_count     BIGINT NOT NULL DEFAULT 0,
    bytes_in        BIGINT NOT NULL DEFAULT 0,
    bytes_out       BIGINT NOT NULL DEFAULT 0,
    -- Per-bucket worst-case status code, useful for the timeline UI.
    last_status     INT,
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (api_key_id, bucket_at, ip, user_agent)
);

CREATE INDEX IF NOT EXISTS apikey_activity_buckets_recent_idx
    ON apikey_activity_buckets (api_key_id, bucket_at DESC);
CREATE INDEX IF NOT EXISTS apikey_activity_buckets_ip_idx
    ON apikey_activity_buckets (api_key_id, ip);
-- API key rotation flow — scheduled handoff with dual-validity window.
--
-- A hard cut-over rotation ("delete old key, create new key") guarantees
-- downtime: any caller still holding the old key fails until they redeploy
-- with the new one. The right pattern is a *dual-validity window*: provision
-- the new key, let both old + new validate concurrently for a configurable
-- overlap (default 7 days), then automatically expire the old key.
--
-- One rotation per (api_key_id, ACTIVE-state). The api-keys table itself
-- already stores the active key; this table tracks the in-flight transition.

CREATE TABLE IF NOT EXISTS api_key_rotations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The original ApiKey row.
    old_key_id      UUID NOT NULL,
    -- The freshly provisioned key. Created in the same transaction as the
    -- rotation row so the API key model itself stays the source of truth
    -- for prefix + hash + scope.
    new_key_id      UUID NOT NULL,
    -- 'PENDING' (just created, both valid) | 'EXPIRED' (worker has revoked old)
    -- | 'CANCELLED' (operator backed out before old expired).
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','EXPIRED','CANCELLED')),
    -- Configurable overlap. Default 7 days; max 30 days enforced in service.
    expires_old_at  TIMESTAMPTZ NOT NULL,
    -- Telemetry: did the caller actually switch? We sample the old key's
    -- last_used_at when we expire; if it was used within 24h of expiry,
    -- we surface a warning in the audit log.
    old_last_used_at TIMESTAMPTZ,
    initiated_by    UUID,
    initiated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ,
    cancelled_at    TIMESTAMPTZ,
    cancellation_reason TEXT
);

-- Only one PENDING rotation per key — operators can't stack rotations
-- on top of each other (would create a key chain we couldn't safely
-- expire).
CREATE UNIQUE INDEX IF NOT EXISTS api_key_rotations_one_pending_idx
    ON api_key_rotations (old_key_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS api_key_rotations_due_idx
    ON api_key_rotations (expires_old_at) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS api_key_rotations_tenant_idx
    ON api_key_rotations (tenant_id, initiated_at DESC);
-- API key lifecycle: creation, hashed storage, rotation, revocation.
-- Keys are stored hashed (argon2/sha256 prefix); the raw secret is only
-- returned to the caller once at creation time. The `key_prefix` column
-- (first 8 chars of the raw key, e.g. "com0_sk_") lets the UI display
-- which key was used on a request without storing the secret.

CREATE TABLE IF NOT EXISTS api_keys (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID,                     -- NULL = tenant-wide key
  name            VARCHAR(120)  NOT NULL,
  key_prefix      VARCHAR(20)   NOT NULL,   -- e.g. "com0_sk_abc12345"
  key_hash        VARCHAR(255)  NOT NULL,   -- argon2id hash of raw key
  scopes          TEXT[]        NOT NULL DEFAULT '{}',
  ip_allowlist    INET[],                   -- NULL = any IP
  rate_limit_rps  INT,                      -- NULL = inherit project limit
  expires_at      TIMESTAMPTZ,
  last_used_at    TIMESTAMPTZ,
  last_used_ip    INET,
  revoked         BOOLEAN       NOT NULL DEFAULT FALSE,
  revoked_at      TIMESTAMPTZ,
  revoked_by      VARCHAR(60),
  created_by      VARCHAR(60),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_keys_tenant_active_idx ON api_keys (tenant_id) WHERE NOT revoked;
CREATE INDEX IF NOT EXISTS api_keys_tenant_project_active_idx ON api_keys (tenant_id, project_id) WHERE NOT revoked;
-- Hash lookup on every request (hot path — single index scan)
CREATE INDEX IF NOT EXISTS api_keys_hash_active_idx ON api_keys (key_hash) WHERE NOT revoked;
-- Expired key sweep
CREATE INDEX IF NOT EXISTS api_keys_expiry_active_idx ON api_keys (expires_at) WHERE expires_at IS NOT NULL AND NOT revoked;

-- ------------------------------------------------------------------ --
-- Rotation log: who rotated, old prefix preserved for audit.

CREATE TABLE IF NOT EXISTS api_key_rotations (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  old_key_id      UUID        NOT NULL,
  new_key_id      UUID        NOT NULL,
  tenant_id       UUID        NOT NULL,
  rotated_by      VARCHAR(60),
  reason          VARCHAR(280),
  rotated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_key_rotations_tenant_rotated_idx ON api_key_rotations (tenant_id, rotated_at DESC);
CREATE INDEX IF NOT EXISTS api_key_rotations_old_key_idx ON api_key_rotations (old_key_id);
-- API request/response recordings for debugging.
--
-- When a customer says "we sent the request and got a weird response",
-- support needs to see the actual bytes. We capture a sampled stream
-- of API calls per tenant — full request line, sanitized headers,
-- request body (with PII redaction applied), response status + body —
-- retained for a short TTL.
--
-- This is intentionally NOT a replacement for audit-events. Audit is
-- the source of truth for "what action did the user take" — recordings
-- are diagnostic byte-level captures with a tight retention (default
-- 24h) and aggressive sampling (default 1%). The redacted_body field
-- strips secret-looking material before persistence.

CREATE TABLE IF NOT EXISTS api_recordings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- The API key prefix that authenticated the request. We never store
    -- the secret half.
    api_key_prefix  TEXT,
    -- 'GET', 'POST', etc.
    method          TEXT NOT NULL,
    path            TEXT NOT NULL,
    query_string    TEXT,
    -- Whitelisted headers as a JSON object (e.g., user-agent, idempotency-key).
    request_headers JSONB NOT NULL DEFAULT '{}',
    request_body    TEXT,
    response_status INTEGER NOT NULL,
    response_headers JSONB NOT NULL DEFAULT '{}',
    response_body   TEXT,
    -- Time taken to handle the request, end-to-end.
    duration_ms     INTEGER NOT NULL,
    -- Source IP (sanitized to /24 for retention) and request id for
    -- cross-referencing logs.
    client_ip       INET,
    request_id      TEXT,
    -- Trace correlator from OpenTelemetry.
    trace_id        TEXT,
    -- 'OK' | 'ERROR' (>=500) | 'CLIENT_ERROR' (4xx).
    outcome         TEXT NOT NULL CHECK (outcome IN ('OK','CLIENT_ERROR','ERROR')),
    captured_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_recordings_tenant_idx
    ON api_recordings (tenant_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS api_recordings_request_id_idx
    ON api_recordings (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS api_recordings_errors_idx
    ON api_recordings (tenant_id, outcome, captured_at DESC)
    WHERE outcome <> 'OK';

-- Per-tenant sampling + retention config. Defaults are conservative
-- so storage doesn't explode for chatty tenants.
CREATE TABLE IF NOT EXISTS api_recording_config (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    -- 0..10000 = basis-point sampling rate (default 100 = 1%).
    sample_rate_bps INTEGER NOT NULL DEFAULT 100
        CHECK (sample_rate_bps BETWEEN 0 AND 10000),
    -- Always-on capture for failures regardless of sampling.
    capture_all_errors BOOLEAN NOT NULL DEFAULT TRUE,
    retention_hours INTEGER NOT NULL DEFAULT 24
        CHECK (retention_hours BETWEEN 1 AND 168),
    redact_body_keys TEXT[] NOT NULL DEFAULT
        ARRAY['password','secret','token','authorization','api_key','client_secret']::TEXT[],
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Audit chain verification ledger.
--
-- Each verification run creates a row here. Auditors love this table —
-- it's the proof that the chain has been *checked*, not just hashed.
-- A row stuck in RUNNING for hours means the cron worker died; a
-- BROKEN row means tampering and is a P1 incident.

CREATE TABLE IF NOT EXISTS audit_chain_verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','PASSED','BROKEN','ERRORED')),
    rows_checked    INT NOT NULL DEFAULT 0,
    first_break_row_id UUID,
    first_break_reason TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS audit_chain_verifications_tenant_idx
    ON audit_chain_verifications (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS audit_chain_verifications_recent_broken_idx
    ON audit_chain_verifications (status, started_at DESC)
    WHERE status = 'BROKEN';
-- Immutable audit event log with SHA-256 hash chain.
-- Support both snake_case and camelCase columns via sync triggers to satisfy
-- all service queries and inserts.
CREATE TABLE IF NOT EXISTS audit_events (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL,
  "tenantId"    UUID,
  project_id    UUID,
  "projectId"   UUID,
  actor_kind    VARCHAR(20)   NOT NULL DEFAULT 'SYSTEM'
                              CHECK (actor_kind IN ('USER','API_KEY','SYSTEM','SUPPORT','AGENT','SUPPORT_IMPERSONATION')),
  "actorKind"   VARCHAR(20),
  actor_id      VARCHAR(60),
  "actorId"     VARCHAR(60),
  actor_email   VARCHAR(320),
  "actorEmail"  VARCHAR(320),
  actor_ip      INET,
  "actorIp"     INET,
  actor_ua      TEXT,
  "actorUa"     TEXT,
  action        VARCHAR(120)  NOT NULL,
  resource_type VARCHAR(60)   NOT NULL,
  "resourceType" VARCHAR(60),
  resource_id   VARCHAR(255),
  "resourceId"  VARCHAR(255),
  outcome       VARCHAR(20)   NOT NULL DEFAULT 'SUCCESS'
                              CHECK (outcome IN ('SUCCESS','FAILURE','DENIED')),
  reason        TEXT,
  request_id    VARCHAR(60),
  "requestId"   VARCHAR(60),
  diff_json     JSONB,
  "diffJson"    JSONB,
  metadata_json JSONB,
  "metadataJson" JSONB,
  prev_hash     VARCHAR(64),
  "prevHash"    VARCHAR(64),
  row_hash      VARCHAR(64)   NOT NULL,
  "rowHash"     VARCHAR(64),
  occurred_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  "createdAt"   TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION sync_audit_events_columns()
RETURNS TRIGGER AS $$
BEGIN
  -- tenant_id
  IF NEW.tenant_id IS NOT NULL AND NEW."tenantId" IS NULL THEN
    NEW."tenantId" := NEW.tenant_id;
  ELSIF NEW."tenantId" IS NOT NULL AND NEW.tenant_id IS NULL THEN
    NEW.tenant_id := NEW."tenantId";
  END IF;

  -- project_id
  IF NEW.project_id IS NOT NULL AND NEW."projectId" IS NULL THEN
    NEW."projectId" := NEW.project_id;
  ELSIF NEW."projectId" IS NOT NULL AND NEW.project_id IS NULL THEN
    NEW.project_id := NEW."projectId";
  END IF;

  -- actor_kind
  IF NEW.actor_kind IS NOT NULL AND NEW."actorKind" IS NULL THEN
    NEW."actorKind" := NEW.actor_kind;
  ELSIF NEW."actorKind" IS NOT NULL AND NEW.actor_kind IS NULL THEN
    NEW.actor_kind := NEW."actorKind";
  END IF;

  -- actor_id
  IF NEW.actor_id IS NOT NULL AND NEW."actorId" IS NULL THEN
    NEW."actorId" := NEW.actor_id;
  ELSIF NEW."actorId" IS NOT NULL AND NEW.actor_id IS NULL THEN
    NEW.actor_id := NEW."actorId";
  END IF;

  -- actor_email
  IF NEW.actor_email IS NOT NULL AND NEW."actorEmail" IS NULL THEN
    NEW."actorEmail" := NEW.actor_email;
  ELSIF NEW."actorEmail" IS NOT NULL AND NEW.actor_email IS NULL THEN
    NEW.actor_email := NEW."actorEmail";
  END IF;

  -- actor_ip
  IF NEW.actor_ip IS NOT NULL AND NEW."actorIp" IS NULL THEN
    NEW."actorIp" := NEW.actor_ip;
  ELSIF NEW."actorIp" IS NOT NULL AND NEW.actor_ip IS NULL THEN
    NEW.actor_ip := NEW."actorIp";
  END IF;

  -- actor_ua
  IF NEW.actor_ua IS NOT NULL AND NEW."actorUa" IS NULL THEN
    NEW."actorUa" := NEW.actor_ua;
  ELSIF NEW."actorUa" IS NOT NULL AND NEW.actor_ua IS NULL THEN
    NEW.actor_ua := NEW."actorUa";
  END IF;

  -- resource_type
  IF NEW.resource_type IS NOT NULL AND NEW."resourceType" IS NULL THEN
    NEW."resourceType" := NEW.resource_type;
  ELSIF NEW."resourceType" IS NOT NULL AND NEW.resource_type IS NULL THEN
    NEW.resource_type := NEW."resourceType";
  END IF;

  -- resource_id
  IF NEW.resource_id IS NOT NULL AND NEW."resourceId" IS NULL THEN
    NEW."resourceId" := NEW.resource_id;
  ELSIF NEW."resourceId" IS NOT NULL AND NEW.resource_id IS NULL THEN
    NEW.resource_id := NEW."resourceId";
  END IF;

  -- request_id
  IF NEW.request_id IS NOT NULL AND NEW."requestId" IS NULL THEN
    NEW."requestId" := NEW.request_id;
  ELSIF NEW."requestId" IS NOT NULL AND NEW.request_id IS NULL THEN
    NEW.request_id := NEW."requestId";
  END IF;

  -- diff_json
  IF NEW.diff_json IS NOT NULL AND NEW."diffJson" IS NULL THEN
    NEW."diffJson" := NEW.diff_json;
  ELSIF NEW."diffJson" IS NOT NULL AND NEW.diff_json IS NULL THEN
    NEW.diff_json := NEW."diffJson";
  END IF;

  -- metadata_json
  IF NEW.metadata_json IS NOT NULL AND NEW."metadataJson" IS NULL THEN
    NEW."metadataJson" := NEW.metadata_json;
  ELSIF NEW."metadataJson" IS NOT NULL AND NEW.metadata_json IS NULL THEN
    NEW.metadata_json := NEW."metadataJson";
  END IF;

  -- prev_hash
  IF NEW.prev_hash IS NOT NULL AND NEW."prevHash" IS NULL THEN
    NEW."prevHash" := NEW.prev_hash;
  ELSIF NEW."prevHash" IS NOT NULL AND NEW.prev_hash IS NULL THEN
    NEW.prev_hash := NEW."prevHash";
  END IF;

  -- row_hash
  IF NEW.row_hash IS NOT NULL AND NEW."rowHash" IS NULL THEN
    NEW."rowHash" := NEW.row_hash;
  ELSIF NEW."rowHash" IS NOT NULL AND NEW.row_hash IS NULL THEN
    NEW.row_hash := NEW."rowHash";
  END IF;

  -- occurred_at / createdAt
  IF NEW.occurred_at IS NOT NULL AND NEW."createdAt" IS NULL THEN
    NEW."createdAt" := NEW.occurred_at;
  ELSIF NEW."createdAt" IS NOT NULL AND NEW.occurred_at IS NULL THEN
    NEW.occurred_at := NEW."createdAt";
  END IF;

  -- Keep in sync on updates
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id <> OLD.tenant_id THEN NEW."tenantId" := NEW.tenant_id; END IF;
    IF NEW."tenantId" <> OLD."tenantId" THEN NEW.tenant_id := NEW."tenantId"; END IF;
    IF NEW.project_id <> OLD.project_id THEN NEW."projectId" := NEW.project_id; END IF;
    IF NEW."projectId" <> OLD."projectId" THEN NEW.project_id := NEW."projectId"; END IF;
    IF NEW.occurred_at <> OLD.occurred_at THEN NEW."createdAt" := NEW.occurred_at; END IF;
    IF NEW."createdAt" <> OLD."createdAt" THEN NEW.occurred_at := NEW."createdAt"; END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_audit_events_columns ON audit_events;
CREATE TRIGGER trg_sync_audit_events_columns
BEFORE INSERT OR UPDATE ON audit_events
FOR EACH ROW EXECUTE FUNCTION sync_audit_events_columns();

-- Prevent UPDATE/DELETE at the row level (audit must be immutable).
-- The app role can only INSERT + SELECT.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_insert_only ON audit_events;
CREATE POLICY audit_insert_only ON audit_events FOR INSERT WITH CHECK (TRUE);
DROP POLICY IF EXISTS audit_select ON audit_events;
CREATE POLICY audit_select ON audit_events FOR SELECT USING (TRUE);

CREATE INDEX IF NOT EXISTS audit_events_tenant_occurred_idx ON audit_events (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_tenant_project_occurred_idx ON audit_events (tenant_id, project_id, occurred_at DESC)
  WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_tenant_action_occurred_idx ON audit_events (tenant_id, action, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_tenant_resource_occurred_idx ON audit_events (tenant_id, resource_type, resource_id, occurred_at DESC)
  WHERE resource_id IS NOT NULL;
-- Auth session management.
-- The users table is declared in _seed_team.sql; this file extends it
-- with authentication-specific columns and creates the session and
-- password-reset tables.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash          TEXT,
  ADD COLUMN IF NOT EXISTS failed_login_attempts  SMALLINT    NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until           TIMESTAMPTZ;

-- ------------------------------------------------------------------ --
-- Refresh tokens: issued on login/signup, rotated on every /refresh.
-- Only the SHA-256 hex hash is stored — raw token returned once.

CREATE TABLE refresh_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  VARCHAR(64) NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  ip_address  INET,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON refresh_tokens (user_id, created_at DESC);
-- Sweep: DELETE FROM refresh_tokens WHERE expires_at < now()
CREATE INDEX ON refresh_tokens (expires_at) WHERE revoked_at IS NULL;

-- ------------------------------------------------------------------ --
-- Password-reset tokens (15-minute TTL, single-use).

CREATE TABLE password_reset_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  VARCHAR(64) NOT NULL UNIQUE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON password_reset_tokens (user_id, created_at DESC);
-- Sweep + check
CREATE INDEX ON password_reset_tokens (expires_at) WHERE used_at IS NULL;
-- Backup verification drills.
--
-- The backup pipeline writes WAL-G archives + daily base backups to
-- S3, but a backup that's never been restored isn't a backup. We run
-- a scheduled "drill" worker that:
--
--   1. Spins up a throwaway Postgres pod
--   2. Restores the latest base + replays WAL to a target timestamp
--   3. Runs a battery of integrity SQL (counts, hash chains, FK refs)
--   4. Records the verdict + tears the pod down
--
-- The drill table is the audit trail. SOC 2 auditors love the row that
-- says "we restored the previous night's backup at 3am UTC and the
-- audit chain hash verified".

CREATE TABLE IF NOT EXISTS backup_drills (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The backup we restored. WAL-G label or basebackup id.
    backup_label    TEXT NOT NULL,
    -- Timestamp we restored *to*. WAL is replayed up to this point so
    -- we can also verify PITR works.
    restore_target_at TIMESTAMPTZ NOT NULL,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','PASSED','FAILED','ABANDONED')),
    -- Per-check results. We aggregate at the end into a single verdict.
    checks_json     JSONB,
    -- Bytes restored + wall-clock time, so a regression in restore
    -- speed shows up before it bites us during a real outage.
    bytes_restored  BIGINT,
    duration_ms     INT,
    error_message   TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS backup_drills_status_idx
    ON backup_drills (status, started_at DESC);
-- Auto-generated seed file for billing_credits

CREATE TABLE IF NOT EXISTS billing_credits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  amount_micros_usd BIGINT,
  reason VARCHAR(255),
  reference_id VARCHAR(255),
  issued_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Auto-generated seed file for billing_refunds

CREATE TABLE IF NOT EXISTS billing_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID,
  tenant_id UUID,
  amount_micros_usd BIGINT,
  reason VARCHAR(255),
  status VARCHAR(50),
  requested_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Bot detection / human verification challenges.
--
-- Distinct from step-up-auth (which proves *identity*); this proves
-- *humanity*. Use cases:
--   • Inbound web form submissions: refuse if the bot score is high.
--   • Embedded chat widget: ramp friction when traffic looks scripted.
--   • Public optin forms: stop scraper abuse.
--   • Webhook ingress with anonymous senders.
--
-- Three challenge kinds, in order of friction:
--   HEURISTIC  — server-side risk score from IP / UA / timing / referrer.
--                No client interaction; we return a verdict instantly.
--   INVISIBLE  — front-end emits a token (Turnstile / hCaptcha / reCAPTCHA
--                v3). We verify with the provider before clearing.
--   INTERACTIVE — full visible challenge (checkbox / puzzle). Friction-y,
--                only used when the score is high or invisible failed.

CREATE TABLE IF NOT EXISTS bot_challenges (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('HEURISTIC','INVISIBLE','INTERACTIVE')),
    -- Provider for INVISIBLE / INTERACTIVE: 'TURNSTILE','HCAPTCHA',
    -- 'RECAPTCHA_V3','RECAPTCHA_V2','PROOF_OF_WORK'.
    provider        TEXT,
    -- 'PENDING' (issued, awaiting client) | 'PASSED' | 'FAILED' |
    -- 'EXPIRED' (timed out).
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','PASSED','FAILED','EXPIRED')),
    -- 0..100 — higher = more bot-likely. Computed at issue time for
    -- HEURISTIC; for INVISIBLE/INTERACTIVE we stamp it post-verify if
    -- the provider returns one.
    bot_score       SMALLINT,
    -- Token returned on PASS — client attaches to the gated request.
    -- Stored as SHA-256 hash so we don't keep the cleartext.
    token_hash      TEXT,
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Captured fingerprint signals — none are PII on their own.
    ip_address      INET,
    user_agent      TEXT,
    referrer        TEXT,
    accept_language TEXT,
    -- Free-form features that fed the score (timing buckets, mouse-move
    -- proxy, header order anomalies). Useful for audits.
    signals         JSONB,
    failure_reason  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS bot_challenges_state_idx
    ON bot_challenges (state, expires_at);
CREATE INDEX IF NOT EXISTS bot_challenges_tenant_idx
    ON bot_challenges (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_challenges_ip_idx
    ON bot_challenges (ip_address, created_at DESC) WHERE ip_address IS NOT NULL;

-- Per-tenant config: which provider/keys, escalation thresholds.
CREATE TABLE IF NOT EXISTS bot_verification_config (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    -- Which provider to default to for INVISIBLE / INTERACTIVE.
    provider        TEXT NOT NULL DEFAULT 'TURNSTILE',
    -- Hashed site-secret reference (resolved via the secrets module by id).
    secret_ref_id   UUID,
    -- Threshold for auto-escalating HEURISTIC → INVISIBLE → INTERACTIVE.
    escalate_invisible_at_score   SMALLINT NOT NULL DEFAULT 40,
    escalate_interactive_at_score SMALLINT NOT NULL DEFAULT 70,
    -- Trusted IP ranges that bypass scoring (internal QA, partner egress).
    trusted_cidrs   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Obsolete, contents moved to _seed_email_bounce_events.sql
-- Brand safety / content moderation for outbound content.
--
-- DLP catches secret leakage; brand safety catches *reputation-damaging*
-- content — profanity, regulated-product mentions (gambling, alcohol,
-- firearms, crypto), medical claims, election content, or competitor
-- name-drops the brand team forbids. Templates that fail the policy
-- get flagged for review before they can be sent.
--
-- Tables:
--   brand_safety_policies — per-tenant policy: which categories block,
--                           which warn, which allow.
--   brand_safety_rules    — individual lexicon / regex entries inside
--                           a policy. Built-in entries are seeded;
--                           tenants add their own.
--   brand_safety_decisions — every evaluation logged for audit.

CREATE TABLE IF NOT EXISTS brand_safety_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Default action for every category not explicitly mapped.
    default_action  TEXT NOT NULL DEFAULT 'ALLOW'
        CHECK (default_action IN ('ALLOW','WARN','BLOCK')),
    -- Per-category actions (jsonb so we can add categories later without
    -- migrations): { profanity: 'WARN', gambling: 'BLOCK', ... }
    category_actions JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS brand_safety_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- NULL tenant_id = built-in rule, applied to all tenants whose
    -- policy doesn't ALLOW the category.
    scope           TEXT NOT NULL CHECK (scope IN ('BUILTIN','TENANT')),
    -- 'profanity','gambling','alcohol','firearms','crypto','medical',
    -- 'election','competitor','custom'.
    category        TEXT NOT NULL,
    -- 'KEYWORD' (case-insensitive substring), 'REGEX' (full regex).
    matcher         TEXT NOT NULL CHECK (matcher IN ('KEYWORD','REGEX')),
    pattern         TEXT NOT NULL,
    -- 'EN','ES','FR','*'. '*' matches all locales.
    language        TEXT NOT NULL DEFAULT '*',
    -- Optional severity: 1 (mild) … 5 (critical). Influences ordering
    -- on the review screen.
    severity        SMALLINT NOT NULL DEFAULT 3
        CHECK (severity BETWEEN 1 AND 5),
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, category, matcher, pattern)
);

CREATE INDEX IF NOT EXISTS brand_safety_rules_active_idx
    ON brand_safety_rules (category, enabled) WHERE enabled = TRUE;

-- Decisions ledger — every evaluation. Important for SOC2-style
-- "show me what we blocked and why" review.
CREATE TABLE IF NOT EXISTS brand_safety_decisions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    policy_id       UUID REFERENCES brand_safety_policies(id) ON DELETE SET NULL,
    message_id      UUID,
    template_id     UUID,
    -- 'ALLOW' | 'WARN' | 'BLOCK'.
    decision        TEXT NOT NULL CHECK (decision IN ('ALLOW','WARN','BLOCK')),
    matched_rules   JSONB NOT NULL DEFAULT '[]',
    decided_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS brand_safety_decisions_tenant_idx
    ON brand_safety_decisions (tenant_id, decided_at DESC);
-- Browser-extension session backend.
--
-- Support agents install a browser extension that surfaces "send this
-- email/SMS as Com0", "search the Com0 KB while I'm in Zendesk", "open
-- this contact's Com0 conversation". The extension needs a per-install
-- session that:
--   1. Doesn't share cookies with the main dashboard (extensions can't
--      reliably read 3rd-party cookies anyway).
--   2. Is revocable independently — if an employee leaves, revoke the
--      extension without touching their other sessions.
--   3. Carries scope restrictions (no full-admin permissions even if
--      the user has them on the dashboard).

CREATE TABLE IF NOT EXISTS browser_extension_installs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    -- 'CHROME','FIREFOX','EDGE','SAFARI' — informational only.
    browser         TEXT NOT NULL,
    extension_version TEXT NOT NULL,
    -- Free-form fingerprint hash for "is this the same install or a
    -- different machine?" detection. Capped at 64 hex chars.
    device_hash     TEXT,
    -- Scopes the extension can use. Defaults to a safe subset; full
    -- admins can grant 'admin:*' explicitly.
    scopes          TEXT[] NOT NULL DEFAULT
        ARRAY['conversations:read','conversations:send','contacts:read','templates:read']::TEXT[],
    -- 'ACTIVE' | 'REVOKED' | 'EXPIRED' (TTL elapsed).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','REVOKED','EXPIRED')),
    -- One-shot enrollment code returned ONCE on /enroll. The extension
    -- exchanges it for a session token via /pair.
    enrollment_code_hash TEXT,
    enrollment_expires_at TIMESTAMPTZ,
    paired_at       TIMESTAMPTZ,
    -- Session token hash. Rotated every 30 days; the extension auto-
    -- refreshes near expiry. We never store the cleartext.
    session_token_hash TEXT,
    session_expires_at TIMESTAMPTZ,
    last_seen_at    TIMESTAMPTZ,
    last_user_agent TEXT,
    revoked_at      TIMESTAMPTZ,
    revoked_reason  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS browser_extension_user_idx
    ON browser_extension_installs (user_id, state);
CREATE INDEX IF NOT EXISTS browser_extension_token_idx
    ON browser_extension_installs (session_token_hash) WHERE state = 'ACTIVE';

-- Action log: every action the extension performs lands here for audit
-- (the extension is the user's privileged surface inside 3rd-party apps).
CREATE TABLE IF NOT EXISTS browser_extension_actions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    install_id      UUID NOT NULL REFERENCES browser_extension_installs(id) ON DELETE CASCADE,
    -- 'OPEN_CONTACT','SEND_MESSAGE','SEARCH_KB','PUSH_TEMPLATE',
    -- 'NOTE_ADDED','SESSION_REFRESH'.
    action          TEXT NOT NULL,
    resource_type   TEXT,
    resource_id     UUID,
    -- Host URL where the action was triggered (e.g. zendesk.com).
    -- Helps debug "the extension fired the wrong action on Salesforce".
    host            TEXT,
    metadata        JSONB,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS browser_extension_actions_install_idx
    ON browser_extension_actions (install_id, occurred_at DESC);
-- Bulk message send jobs.
--
-- A "bulk job" is the customer's CSV upload (or JSONL — same shape).
-- Each row is unpacked into an individual message_send row that the
-- normal dispatcher path consumes. We carry the bulk_job_id all the
-- way through so the dashboard can render per-row status without a
-- second join. Drip rate + scheduled-for handle the ramp.
--
-- Two tables:
--
--   • bulk_jobs       — one row per upload. Tracks lifecycle, totals,
--                       drip rate, scheduling window, source S3 key.
--   • bulk_job_rows   — one row per recipient. Status mirrors the
--                       Message lifecycle. Per-row idempotency_key is
--                       derived from (bulk_job_id, row_seq) so
--                       customers can safely retry the upload.

CREATE TABLE IF NOT EXISTS bulk_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    channel         TEXT NOT NULL,            -- EMAIL | SMS | WHATSAPP | PUSH
    template_id     UUID,
    sender_id       UUID,
    -- Source: the operator's CSV in S3 OR the inline rows the API call carried.
    source_kind     TEXT NOT NULL CHECK (source_kind IN ('CSV_S3', 'INLINE')),
    source_s3_key   TEXT,
    -- Drip rate. 0 = full speed.
    rate_per_minute INT NOT NULL DEFAULT 0,
    -- Scheduling window. Sends only land between these times in the
    -- project's local tz. Null = no window.
    window_start_hour INT,
    window_end_hour   INT,
    -- Aggregate counters.
    total_rows      BIGINT NOT NULL DEFAULT 0,
    sent_rows       BIGINT NOT NULL DEFAULT 0,
    failed_rows     BIGINT NOT NULL DEFAULT 0,
    skipped_rows    BIGINT NOT NULL DEFAULT 0,
    -- Lifecycle.
    status          TEXT NOT NULL DEFAULT 'DRAFT'
                    CHECK (status IN ('DRAFT','VALIDATING','READY','RUNNING','PAUSED','COMPLETED','FAILED','CANCELLED')),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bulk_jobs_project_status_idx
    ON bulk_jobs (project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS bulk_job_rows (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id          UUID NOT NULL REFERENCES bulk_jobs(id) ON DELETE CASCADE,
    row_seq         INT NOT NULL,                 -- line number in source
    recipient       TEXT NOT NULL,                -- E.164 / email / token
    variables_json  JSONB NOT NULL DEFAULT '{}',  -- per-row template variables
    -- The Message row produced by this bulk row, once dispatched.
    message_id      UUID,
    status          TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING','VALIDATED','QUEUED','SENT','FAILED','SKIPPED')),
    failure_code    TEXT,
    failure_message TEXT,
    scheduled_for   TIMESTAMPTZ,
    queued_at       TIMESTAMPTZ,
    UNIQUE (job_id, row_seq)
);

CREATE INDEX IF NOT EXISTS bulk_job_rows_job_status_idx
    ON bulk_job_rows (job_id, status, row_seq);
CREATE INDEX IF NOT EXISTS bulk_job_rows_pending_schedule_idx
    ON bulk_job_rows (scheduled_for)
    WHERE status IN ('PENDING','VALIDATED');
-- Bring-your-own-key (BYOK) LLM credentials.
--
-- Tenants on Business+ plans plug in their own OpenAI / Anthropic /
-- Google / etc. API keys. We store the secret envelope-encrypted with
-- a master Fernet key (BYOK_MASTER_KEY env) and never log the cleartext.
-- The control plane reveals the secret exactly once at creation
-- (Stripe-style) — after that, only the last4 + fingerprint are visible
-- in the dashboard.

CREATE TABLE IF NOT EXISTS tenant_llm_credentials (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID         NOT NULL,
  provider          VARCHAR(40)  NOT NULL,            -- anthropic, openai, google, mistral, azure
  label             VARCHAR(120) NOT NULL,            -- operator-friendly name
  encrypted_secret  BYTEA        NOT NULL,            -- Fernet ciphertext of API key
  key_fingerprint   CHAR(16)     NOT NULL,            -- sha256(key)[:16], for audit
  key_last4         CHAR(4)      NOT NULL,            -- last 4 chars of secret, for UI
  endpoint          TEXT,                              -- override base URL (Azure / Bedrock / self-host)
  enabled           BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by        UUID,                              -- TenantMember.id
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  rotated_at        TIMESTAMPTZ,
  last_used_at      TIMESTAMPTZ,
  deleted_at        TIMESTAMPTZ
);

-- One enabled credential per (tenant, provider). Customers who want to
-- A/B between two keys must disable one first; this keeps the routing
-- semantics unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS ix_tenant_llm_creds_active
  ON tenant_llm_credentials (tenant_id, provider)
  WHERE enabled = TRUE AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_tenant_llm_creds_tenant
  ON tenant_llm_credentials (tenant_id, provider)
  WHERE deleted_at IS NULL;
-- Campaign message queue: one row per (campaign × contact × channel).
-- Queued by the expansion worker, drained by the dispatcher.

CREATE TABLE IF NOT EXISTS campaign_messages (
  id           UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id  UUID         NOT NULL,
  contact_id   UUID         NOT NULL,
  channel      VARCHAR(20)  NOT NULL,
  status       VARCHAR(20)  NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING','SENDING','SENT','DELIVERED','FAILED','SKIPPED')),
  message_id   UUID,                    -- set once the message row is created
  queued_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  sent_at      TIMESTAMPTZ,
  tenant_id    UUID,                    -- denorm for partitioning / RLS
  project_id   UUID,                    -- denorm for analytics
  UNIQUE (campaign_id, contact_id)
);

CREATE INDEX IF NOT EXISTS cm_campaign_status_idx
  ON campaign_messages (campaign_id, status, queued_at ASC);
CREATE INDEX IF NOT EXISTS cm_contact_idx
  ON campaign_messages (contact_id, queued_at DESC);
-- Multi-channel campaigns.
--
-- A campaign is a batch send to a saved segment (or ad-hoc audience) with
-- scheduling, budget cap, A/B experiment integration, channel cascade, and
-- per-run stats. It sits above the raw messaging layer: the campaign engine
-- generates individual message queue entries; the existing dispatchers
-- deliver them.
--
-- Cascade: if party has no WhatsApp consent, fall back to SMS; if no SMS
-- opt-in, fall back to email. The ordered `cascade_channels` array encodes
-- this preference list.

CREATE TABLE IF NOT EXISTS campaigns (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'IN_APP' | 'RCS' | 'CASCADE'
    channel         TEXT NOT NULL,
    -- For CASCADE campaigns: ordered preferred channels.
    cascade_channels TEXT[] NOT NULL DEFAULT '{}',
    -- Target audience.
    segment_id      UUID,
    -- For ad-hoc audience: raw JSON filter (same shape as segment builder).
    audience_filter JSONB,
    -- Template per channel (for CASCADE, one template_id per channel in JSON).
    template_id     UUID,
    -- A/B experiment linked to this campaign.
    experiment_id   UUID,
    -- Scheduling.
    -- 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN
            ('DRAFT','SCHEDULED','RUNNING','PAUSED','COMPLETED','CANCELLED','FAILED')),
    scheduled_at    TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- Budget cap: hard stop once spend_cents reaches this. NULL = unlimited.
    budget_cents    BIGINT,
    spend_cents     BIGINT NOT NULL DEFAULT 0,
    -- Sending rate limit: messages per minute (NULL = unlimited).
    rate_per_minute INTEGER,
    -- Timezone for scheduled_at display + quiet-hours enforcement.
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    -- Stats (denormalised counters updated by the analytics worker).
    total_recipients    BIGINT NOT NULL DEFAULT 0,
    messages_queued     BIGINT NOT NULL DEFAULT 0,
    messages_sent       BIGINT NOT NULL DEFAULT 0,
    messages_delivered  BIGINT NOT NULL DEFAULT 0,
    messages_failed     BIGINT NOT NULL DEFAULT 0,
    opens               BIGINT NOT NULL DEFAULT 0,
    clicks              BIGINT NOT NULL DEFAULT 0,
    unsubscribes        BIGINT NOT NULL DEFAULT 0,
    conversions         BIGINT NOT NULL DEFAULT 0,
    -- Who created / last modified.
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaigns_tenant_status_idx
    ON campaigns (tenant_id, project_id, status, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS campaigns_scheduled_idx
    ON campaigns (scheduled_at)
    WHERE status = 'SCHEDULED' AND scheduled_at IS NOT NULL;

-- Per-recipient send row — one row per (campaign, contact).
-- Written by the campaign expansion worker; read by the dispatcher.
CREATE TABLE IF NOT EXISTS campaign_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id     UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Which channel was actually used (after cascade resolution).
    channel         TEXT NOT NULL,
    -- The underlying message_id once dispatched.
    message_id      UUID,
    -- 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'SKIPPED'
    status          TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED','SENT','DELIVERED','FAILED','SKIPPED')),
    -- SKIPPED reason: 'NO_CONSENT' | 'DNC_BLOCKED' | 'SUPPRESSED' | 'BUDGET_EXCEEDED'
    skip_reason     TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at         TIMESTAMPTZ,
    PRIMARY KEY (id)  -- already set above; belt+suspenders for partitioning
);
CREATE INDEX IF NOT EXISTS campaign_messages_campaign_status_idx
    ON campaign_messages (campaign_id, status);
CREATE INDEX IF NOT EXISTS campaign_messages_contact_idx
    ON campaign_messages (contact_id, campaign_id);
CREATE INDEX IF NOT EXISTS campaign_messages_queued_idx
    ON campaign_messages (queued_at ASC) WHERE status = 'QUEUED';
-- Carrier outage notice board — operator-curated, customer-visible status
-- of upstream provider + downstream carrier health.
--
-- Twilio + competitors are notoriously opaque about *which* downstream
-- carrier is degraded when traffic dips. Customers ask "is it me or them?"
-- and we want to answer that in the dashboard, not by reading our internal
-- incident channel.
--
-- Two row kinds:
--   • PROVIDER outage  — our upstream (Twilio/Sinch/etc.) is degraded.
--   • CARRIER  outage  — a specific destination carrier (AT&T US, Vodafone
--                        DE) is degraded, often regional.
--
-- We populate this table from three sources:
--   1. Manual notices entered by on-call when we see provider issues.
--   2. Auto-detected anomalies from provider_health + sender_health
--      observations (high latency / high failure for one provider).
--   3. Webhook ingestion from upstream status pages (Twilio Statuspage,
--      Vonage Statuspage RSS) — we mirror their advisory to give one
--      consistent surface area.
--
-- The "affected_channels" + "affected_countries" columns let the
-- dispatcher gracefully de-prioritize a degraded path: a SMS to a US
-- AT&T number when AT&T is in DEGRADED state and a healthier provider
-- exists for that route flips to the alternative.

CREATE TABLE IF NOT EXISTS carrier_outages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- 'PROVIDER' (upstream) | 'CARRIER' (downstream)
    kind            TEXT NOT NULL CHECK (kind IN ('PROVIDER','CARRIER')),
    -- Identifier: provider name for PROVIDER, MCCMNC or carrier slug for CARRIER.
    target          TEXT NOT NULL,
    -- Friendly label for the dashboard (e.g. "AT&T Mobility (US)").
    display_label   TEXT NOT NULL,
    -- 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED'
    status          TEXT NOT NULL DEFAULT 'INVESTIGATING'
        CHECK (status IN ('INVESTIGATING','IDENTIFIED','MONITORING','RESOLVED')),
    -- 'OPERATIONAL'|'DEGRADED'|'PARTIAL_OUTAGE'|'MAJOR_OUTAGE'
    severity        TEXT NOT NULL DEFAULT 'DEGRADED'
        CHECK (severity IN ('OPERATIONAL','DEGRADED','PARTIAL_OUTAGE','MAJOR_OUTAGE')),
    affected_channels TEXT[] NOT NULL DEFAULT '{}',  -- ['sms','voice']
    affected_countries TEXT[] NOT NULL DEFAULT '{}', -- ISO-3166 alpha-2
    -- One-paragraph public-facing summary. Markdown ok.
    summary         TEXT NOT NULL,
    -- 'manual' | 'autodetect' | 'mirrored_<upstream>' (provenance).
    source          TEXT NOT NULL DEFAULT 'manual',
    -- For mirrored entries: the upstream's incident id.
    external_ref    TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,
    -- TRUE = visible on the public status page; FALSE = internal-only
    -- (autodetected anomalies start internal until on-call confirms).
    public_visible  BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carrier_outages_active_idx
    ON carrier_outages (status, started_at DESC)
    WHERE status <> 'RESOLVED';
CREATE INDEX IF NOT EXISTS carrier_outages_target_idx
    ON carrier_outages (kind, target, status);
CREATE INDEX IF NOT EXISTS carrier_outages_public_idx
    ON carrier_outages (public_visible, started_at DESC)
    WHERE public_visible = TRUE;

-- Per-update timeline (status page renders this).
CREATE TABLE IF NOT EXISTS carrier_outage_updates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    outage_id       UUID NOT NULL REFERENCES carrier_outages(id) ON DELETE CASCADE,
    -- 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED' | 'COMMENT'
    update_kind     TEXT NOT NULL,
    body            TEXT NOT NULL,
    posted_by       UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carrier_outage_updates_outage_idx
    ON carrier_outage_updates (outage_id, created_at DESC);
-- Auto-generated seed file for cascade_executions

CREATE TABLE IF NOT EXISTS cascade_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID,
  rule_set_id UUID,
  contact_id UUID,
  trigger_event VARCHAR(255),
  payload_json JSONB,
  status VARCHAR(50) DEFAULT 'PENDING',
  stopped_reason VARCHAR(255),
  completed_at TIMESTAMPTZ,
  steps_sent INT DEFAULT 0,
  started_at TIMESTAMPTZ DEFAULT now(),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Auto-generated seed file for cascade_step_executions

CREATE TABLE IF NOT EXISTS cascade_step_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID,
  step_id UUID,
  channel VARCHAR(50),
  message_id UUID,
  status VARCHAR(50),
  skip_reason VARCHAR(255),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
-- Per-channel quota allocations: divides monthly capacity across projects.
-- Concurrency-safe atomic increment via CTE (see channel-quota.service.ts).

CREATE TABLE IF NOT EXISTS channel_quota_allocations (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL,
  project_id      UUID,                    -- NULL = tenant-wide fallback
  channel         VARCHAR(20)  NOT NULL
                  CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  period_capacity BIGINT       NOT NULL DEFAULT 0,
  consumed        BIGINT       NOT NULL DEFAULT 0,
  period_kind     VARCHAR(20)  NOT NULL DEFAULT 'MONTHLY'
                  CHECK (period_kind IN ('DAILY','WEEKLY','MONTHLY','ROLLING_30D')),
  period_start    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  period_end      TIMESTAMPTZ  NOT NULL DEFAULT (now() + interval '1 month'),
  overage_policy  VARCHAR(20)  NOT NULL DEFAULT 'HARD_BLOCK'
                  CHECK (overage_policy IN ('HARD_BLOCK','SOFT_ALERT','BURST_10','BURST_25','BURST_50')),
  exhausted_at    TIMESTAMPTZ,
  created_by      UUID,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
);

CREATE UNIQUE INDEX IF NOT EXISTS cqa_unique 
  ON channel_quota_allocations (tenant_id, COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), channel);

CREATE INDEX IF NOT EXISTS cqa_tenant_channel_idx
  ON channel_quota_allocations (tenant_id, channel);
CREATE INDEX IF NOT EXISTS cqa_period_reset_idx
  ON channel_quota_allocations (period_end, period_kind)
  WHERE period_kind <> 'ROLLING_30D';
-- Per-channel quota allocator.
--
-- `limits` enforces *plan-level* caps (total messages/month). `quotas`
-- handles the next layer: dividing a tenant's monthly capacity across
-- projects + channels so one project's marketing blast doesn't starve
-- another's transactional sends.
--
-- Allocations are hierarchical:
--   tenant ─┬── project A ─┬── SMS:   50k / month
--           │              ├── email: 500k / month
--           │              └── voice: 1k min
--           └── project B ─┴── ...
--
-- The send pipeline calls `reserve(tenant, project, channel, n)` before
-- dispatch — succeeds if the bucket has headroom, fails fast otherwise.
-- Counters reset on each billing period (default: calendar month).

CREATE TABLE IF NOT EXISTS channel_quota_allocations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- 'SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM'.
    channel         TEXT NOT NULL,
    -- Allocated capacity for the current period. Capacity is in *channel
    -- native units*: SMS=segments, email=messages, voice=minutes, push=
    -- notifications, etc.
    period_capacity BIGINT NOT NULL,
    consumed        BIGINT NOT NULL DEFAULT 0,
    -- Period anchor. The reset worker picks 'MONTHLY' rows on the 1st,
    -- 'WEEKLY' on Mondays. 'ROLLING_30D' resets continuously.
    period_kind     TEXT NOT NULL DEFAULT 'MONTHLY'
        CHECK (period_kind IN ('DAILY','WEEKLY','MONTHLY','ROLLING_30D')),
    period_start    TIMESTAMPTZ NOT NULL DEFAULT date_trunc('month', now()),
    period_end      TIMESTAMPTZ NOT NULL DEFAULT (date_trunc('month', now()) + INTERVAL '1 month'),
    -- Optional overage policy. 'HARD_BLOCK' (default), 'SOFT_ALERT'
    -- (send anyway, fire alert), 'BURST_X' (allow up to X% over).
    overage_policy  TEXT NOT NULL DEFAULT 'HARD_BLOCK'
        CHECK (overage_policy IN ('HARD_BLOCK','SOFT_ALERT','BURST_10','BURST_25','BURST_50')),
    -- Set when the bucket exhausts so the dashboard can surface "you hit
    -- your SMS cap on day 17 of the period".
    exhausted_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_quota_allocations_tenant_project_channel_ux 
    ON channel_quota_allocations (tenant_id, COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), channel);

CREATE INDEX IF NOT EXISTS channel_quota_lookup_idx
    ON channel_quota_allocations (tenant_id, project_id, channel);
CREATE INDEX IF NOT EXISTS channel_quota_reset_idx
    ON channel_quota_allocations (period_end) WHERE period_kind <> 'ROLLING_30D';
-- Per-project channel enablement and provider binding.
-- A channel row says "project X can send EMAIL via provider SENDGRID
-- using credentials row Y." Multiple channels of the same kind can
-- coexist per project (e.g. two email providers for failover/LCR),
-- but only one may be is_primary at a time.

CREATE TABLE IF NOT EXISTS channels (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind            VARCHAR(20)   NOT NULL
                                CHECK (kind IN
                                  ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                   'PUSH','IN_APP','SOCIAL_DM')),
  provider        VARCHAR(40)   NOT NULL,   -- e.g. SENDGRID, TWILIO, META
  -- FK to provider_credentials; NULL = use tenant-level default
  credentials_id  UUID,
  is_primary      BOOLEAN       NOT NULL DEFAULT FALSE,
  is_enabled      BOOLEAN       NOT NULL DEFAULT TRUE,
  -- Routing weight for LCR load-balancing across providers (0–100)
  weight          SMALLINT      NOT NULL DEFAULT 100,
  -- Provider-specific config (subaccount_sid, from_domain, etc.).
  -- Credential values are envelope-encrypted at rest by the app layer.
  config_json     JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

-- Only one primary per project + channel kind at a time
CREATE UNIQUE INDEX IF NOT EXISTS channels_primary_unique
  ON channels (project_id, kind)
  WHERE is_primary AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS channels_project_kind_provider_unique
  ON channels (project_id, kind, provider);

CREATE INDEX IF NOT EXISTS channels_project_kind_idx ON channels (project_id, kind) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS channels_tenant_kind_idx ON channels (tenant_id, kind)  WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Per-channel send rate limits (enforced by the dispatcher).

CREATE TABLE IF NOT EXISTS channel_send_limits (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id  UUID        NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  "window"      VARCHAR(10) NOT NULL
              CHECK ("window" IN ('SECOND','MINUTE','HOUR','DAY')),
  max_count   INT         NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel_id, "window")
);

CREATE INDEX IF NOT EXISTS channel_send_limits_channel_id_idx ON channel_send_limits (channel_id);
-- Provider failover chaos exercises ("game days").
--
-- Once a quarter we deliberately yank a provider — set its breaker
-- open, refuse its credentials, throttle to 1 RPS — and see whether
-- the rest of the platform actually fails over cleanly. Without this
-- exercise, you only find out your fallback is broken at 3am during
-- a real outage.
--
-- Two row classes:
--
--   • chaos_exercises    — the parent: who scheduled it, what scope,
--                          start/end window, current state.
--   • chaos_observations — minute-bucketed metrics during the exercise
--                          (success rate, P95 latency, breaker state).
--                          Drives the post-exercise report.
--
-- The exercise model is deliberately conservative: only one active per
-- tenant, max 30-minute window, abort button immediately resets state.

CREATE TABLE IF NOT EXISTS chaos_exercises (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- What we're injecting.
    fault_kind      TEXT NOT NULL
                    CHECK (fault_kind IN ('BREAKER_OPEN','AUTH_FAIL','LATENCY','RATE_LIMIT')),
    -- Targets — fault applies to these (channel, provider) pairs.
    target_channel  TEXT NOT NULL,
    target_provider TEXT NOT NULL,
    -- Behaviour params: latency adds N ms, rate_limit caps at N rps,
    -- auth_fail returns 401 N% of the time. Schema-light JSON so we
    -- can add fault kinds without a migration.
    fault_params    JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Window.
    scheduled_start TIMESTAMPTZ NOT NULL,
    scheduled_end   TIMESTAMPTZ NOT NULL,
    actual_start    TIMESTAMPTZ,
    actual_end      TIMESTAMPTZ,
    status          TEXT NOT NULL DEFAULT 'SCHEDULED'
                    CHECK (status IN ('SCHEDULED','RUNNING','COMPLETED','ABORTED','FAILED')),
    abort_reason    TEXT,
    -- Verdict — hand-edited after the post-mortem.
    verdict         TEXT,
    runbook_link    TEXT,
    requested_by    UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chaos_exercises_active_idx
    ON chaos_exercises (status, scheduled_start)
    WHERE status IN ('SCHEDULED','RUNNING');
CREATE UNIQUE INDEX IF NOT EXISTS chaos_exercises_one_active_per_tenant_idx
    ON chaos_exercises (tenant_id)
    WHERE status IN ('SCHEDULED','RUNNING');

CREATE TABLE IF NOT EXISTS chaos_observations (
    exercise_id     UUID NOT NULL REFERENCES chaos_exercises(id) ON DELETE CASCADE,
    bucket_at       TIMESTAMPTZ NOT NULL,
    -- The fallback provider that picked up the slack.
    fallback_provider TEXT,
    success_rate    NUMERIC(5, 4) NOT NULL,
    p95_latency_ms  INT,
    failover_rate   NUMERIC(5, 4),       -- pct of sends that re-routed
    PRIMARY KEY (exercise_id, bucket_at)
);
-- Tenant churn risk scoring.
--
-- Customer success needs an early warning system: which tenants are
-- trending toward churn so we can intervene before they cancel. We
-- compute a 0..100 score per tenant on a daily sweep, persisted here
-- so the CS dashboard has a snapshot to sort/filter against (vs.
-- recomputing from raw events on every page load).
--
-- Signals (weighted in service code):
--   • 30-day send volume delta (down >50% over 14 days = strong signal)
--   • support ticket count + sentiment (more tickets, more negative)
--   • billing-failure events
--   • API error rate trend
--   • feature breadth (single-channel tenants churn more than multi-)
--   • days since last login by any team member
--
-- We keep the history (one row per (tenant, computed_at::date)) so we
-- can plot the trend on each tenant's CS panel.

CREATE TABLE IF NOT EXISTS churn_risk_scores (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- 0 (no risk) .. 100 (imminent). We bucket in service code:
    --   0..30 = healthy, 31..60 = watch, 61..85 = at-risk, 86+ = critical
    score           SMALLINT NOT NULL CHECK (score BETWEEN 0 AND 100),
    bucket          TEXT NOT NULL CHECK (bucket IN ('HEALTHY','WATCH','AT_RISK','CRITICAL')),
    -- Top-3 contributing signals as { signal: weight }. The CS dashboard
    -- surfaces these so the rep knows *why* it's flagged.
    top_signals     JSONB NOT NULL DEFAULT '[]',
    -- Full signal dump for audit + future retraining.
    raw_signals     JSONB NOT NULL DEFAULT '{}',
    computed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, computed_at)
);

CREATE INDEX IF NOT EXISTS churn_risk_recent_idx
    ON churn_risk_scores (tenant_id, computed_at DESC);
CREATE INDEX IF NOT EXISTS churn_risk_bucket_idx
    ON churn_risk_scores (bucket, computed_at DESC)
    WHERE bucket IN ('AT_RISK','CRITICAL');
-- Per-contact consent timeline.
--
-- The Contact row holds the *current* consent flags (consentEmail,
-- consentSms, etc). For GDPR + CCPA + CASL, that's not enough — we
-- need to prove *when* and *how* the recipient gave or withdrew
-- consent. This table is the immutable history.
--
-- Every flip of a consent flag (via the preference center, an STOP
-- reply, a CSAT-driven opt-out, a manual operator change) writes a
-- row here. The Contact row's flags are derived from the latest row
-- per (contact, channel).
--
-- "Source" tells the regulator whether consent was obtained
-- legitimately:
--
--   • CHECKBOX        — operator enabled an unchecked-by-default opt-in
--   • DOUBLE_OPT_IN   — recipient confirmed via email/SMS link
--   • PREFERENCE      — preference center toggle
--   • OPERATOR        — manual change via dashboard
--   • SUPPRESSION     — automatic (STOP reply, hard bounce, complaint)
--   • DSR             — data subject request (RESTRICT/OBJECT verb)
--   • IMPORT          — CSV upload (operator must vouch the list is consented)

CREATE TABLE IF NOT EXISTS consent_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    channel         TEXT NOT NULL CHECK (channel IN ('EMAIL','SMS','WHATSAPP','PUSH','VOICE')),
    -- TRUE = consent granted; FALSE = withdrawn.
    granted         BOOLEAN NOT NULL,
    source          TEXT NOT NULL
                    CHECK (source IN ('CHECKBOX','DOUBLE_OPT_IN','PREFERENCE','OPERATOR','SUPPRESSION','DSR','IMPORT')),
    -- Free-form proof: IP address + user agent for opt-ins, message
    -- id for STOP replies, operator id + reason for manual changes.
    evidence_json   JSONB,
    -- Backref to a request — preference-center token, suppression
    -- entry id, DSR request id, etc. Regulators love the breadcrumb.
    correlated_with TEXT,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Hash-chained: same pattern as audit_events. A consent log that
    -- can be silently edited isn't worth the storage.
    prev_hash       TEXT,
    row_hash        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS consent_events_contact_idx
    ON consent_events (contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS consent_events_tenant_recent_idx
    ON consent_events (tenant_id, occurred_at DESC);
-- Auto-generated seed file for consent_grants

CREATE TABLE IF NOT EXISTS consent_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
-- Duplicate, merged into _seed_consent.sql
-- Consent definitions (what tenants ask for, versioned)
CREATE TABLE IF NOT EXISTS consent_definitions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  name        TEXT NOT NULL,
  channel     TEXT NOT NULL,
  purpose     TEXT NOT NULL,          -- MARKETING | TRANSACTIONAL | SERVICE | RESEARCH
  description TEXT NOT NULL,
  legal_basis TEXT NOT NULL DEFAULT 'CONSENT',  -- CONSENT | LEGITIMATE_INTEREST | CONTRACT | LEGAL_OBLIGATION
  version     INTEGER NOT NULL DEFAULT 1,
  is_current  BOOLEAN NOT NULL DEFAULT true,
  locale      TEXT NOT NULL DEFAULT 'en',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cd_purpose_ck CHECK (purpose IN ('MARKETING','TRANSACTIONAL','SERVICE','RESEARCH')),
  CONSTRAINT cd_legal_ck   CHECK (legal_basis IN ('CONSENT','LEGITIMATE_INTEREST','CONTRACT','LEGAL_OBLIGATION'))
);
CREATE UNIQUE INDEX IF NOT EXISTS cd_project_name_version_ux ON consent_definitions(project_id, name, version);
CREATE INDEX IF NOT EXISTS cd_project_current_idx ON consent_definitions(project_id) WHERE is_current = true;

-- Contact consent records (one row per contact × definition × grant/revoke)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' 
          AND c.relname = 'consent_records'
          AND c.relkind <> 'p'
    ) THEN
        DROP TABLE public.consent_records CASCADE;
    END IF;
END
$$;

CREATE TABLE IF NOT EXISTS consent_records (
  id              UUID DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  contact_id      UUID NOT NULL,
  definition_id   UUID NOT NULL REFERENCES consent_definitions(id),
  action          TEXT NOT NULL,   -- GRANT | REVOKE | WITHDRAW | EXPIRE
  consent_given   BOOLEAN NOT NULL,
  channel         TEXT,
  ip_address_enc  BYTEA,           -- AES-GCM encrypted for GDPR
  user_agent      TEXT,
  capture_url     TEXT,
  form_id         UUID,            -- FK to optin_forms if applicable
  proof_hash      TEXT,            -- SHA-256 of (contactId+definitionId+timestamp+ip)
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ,
  PRIMARY KEY (id, occurred_at),
  CONSTRAINT cr_action_ck CHECK (action IN ('GRANT','REVOKE','WITHDRAW','EXPIRE'))
) PARTITION BY RANGE (occurred_at);
CREATE TABLE IF NOT EXISTS consent_records_default PARTITION OF consent_records DEFAULT;
CREATE INDEX IF NOT EXISTS cr_contact_def_idx ON consent_records(contact_id, definition_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS cr_project_occurred_idx ON consent_records(project_id, occurred_at DESC);

-- Current consent state per contact × definition (materialized for hot-path checks)
CREATE TABLE IF NOT EXISTS consent_state (
  project_id    UUID NOT NULL,
  contact_id    UUID NOT NULL,
  definition_id UUID NOT NULL REFERENCES consent_definitions(id),
  consent_given BOOLEAN NOT NULL,
  last_record_id UUID NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, contact_id, definition_id)
);
CREATE INDEX IF NOT EXISTS cs_contact_idx ON consent_state(contact_id);
-- Contact deduplication engine.
--
-- The same real person often exists multiple times: once from an email
-- campaign import, once from a WhatsApp opt-in, once from a CRM sync.
-- The dedup worker computes merge candidates by scoring pairs on
-- shared email, phone, name fuzzy-match, and social-ID overlap.
-- An operator (or auto-merge rule) then merges survivors, redirecting
-- all message history + suppression records to the canonical contact_id.
--
-- Hard rule: merges are fully reversible via the history table so the
-- DSR "right to rectification" endpoint can undo a bad auto-merge.

CREATE TABLE IF NOT EXISTS contact_merge_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    -- Conditions that together qualify a pair as a merge candidate.
    -- 'EMAIL_EXACT'  — same email (case-insensitive)
    -- 'PHONE_EXACT'  — same E.164 number
    -- 'NAME_FUZZY'   — Jaro-Winkler >= threshold
    -- 'SOCIAL_ID'    — same platform social_id
    conditions      TEXT[] NOT NULL,
    -- Min confidence score (0–1) to auto-merge without human review.
    auto_merge_threshold NUMERIC(4,3),
    -- Max score below which we discard the pair entirely.
    min_score       NUMERIC(4,3) NOT NULL DEFAULT 0.700,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contact_merge_rules_tenant_idx
    ON contact_merge_rules (tenant_id) WHERE enabled = TRUE;

-- Candidate pairs generated by the dedup worker.
CREATE TABLE IF NOT EXISTS contact_merge_candidates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    -- Smaller UUID first to avoid (A,B)/(B,A) duplication.
    contact_id_a    UUID NOT NULL,
    contact_id_b    UUID NOT NULL,
    -- Composite score 0–1.
    score           NUMERIC(5,4) NOT NULL,
    -- Which conditions matched ('EMAIL_EXACT','PHONE_EXACT', etc.)
    matched_conditions TEXT[] NOT NULL DEFAULT '{}',
    -- 'PENDING' | 'MERGED' | 'DISMISSED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','MERGED','DISMISSED')),
    auto_merge      BOOLEAN NOT NULL DEFAULT FALSE,
    reviewed_by     UUID,
    reviewed_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (contact_id_a, contact_id_b),
    CHECK (contact_id_a < contact_id_b)
);
CREATE INDEX IF NOT EXISTS contact_merge_candidates_tenant_pending_idx
    ON contact_merge_candidates (tenant_id, status, score DESC)
    WHERE status = 'PENDING';

-- Full history of executed merges. Enables unmerge / audit.
CREATE TABLE IF NOT EXISTS contact_merge_history (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    -- The contact that survived.
    canonical_id    UUID NOT NULL,
    -- The contact that was absorbed (soft-deleted after merge).
    absorbed_id     UUID NOT NULL,
    -- Snapshot of the absorbed contact's fields at merge time (JSON).
    absorbed_snapshot JSONB NOT NULL DEFAULT '{}',
    -- Who triggered it.
    actor_id        UUID,
    actor_kind      TEXT,           -- 'auto' | 'tenant_member' | 'api_key'
    candidate_id    UUID REFERENCES contact_merge_candidates(id),
    merged_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Populated if later un-merged.
    unmerged_at     TIMESTAMPTZ,
    unmerged_by     UUID
);
CREATE INDEX IF NOT EXISTS contact_merge_history_canonical_idx
    ON contact_merge_history (canonical_id, merged_at DESC);
CREATE INDEX IF NOT EXISTS contact_merge_history_absorbed_idx
    ON contact_merge_history (absorbed_id);
-- CSV/JSONL contact import jobs
CREATE TABLE IF NOT EXISTS contact_import_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  name            TEXT NOT NULL,
  source_type     TEXT NOT NULL DEFAULT 'CSV',   -- CSV | JSONL | SFTP | API
  file_key        TEXT,                          -- S3 object key of uploaded file
  file_size_bytes BIGINT,
  row_count       INTEGER,                       -- set after parse
  status          TEXT NOT NULL DEFAULT 'PENDING',
  column_mapping  JSONB NOT NULL DEFAULT '{}',   -- {"csv_col": "contact_field", ...}
  options_json    JSONB NOT NULL DEFAULT '{}',   -- dedup strategy, list_id, tag, etc.
  rows_processed  INTEGER NOT NULL DEFAULT 0,
  rows_created    INTEGER NOT NULL DEFAULT 0,
  rows_updated    INTEGER NOT NULL DEFAULT 0,
  rows_skipped    INTEGER NOT NULL DEFAULT 0,
  rows_failed     INTEGER NOT NULL DEFAULT 0,
  error_msg       TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_by      UUID NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cij_source_ck CHECK (source_type IN ('CSV','JSONL','SFTP','API')),
  CONSTRAINT cij_status_ck  CHECK (status IN (
    'PENDING','PARSING','RUNNING','COMPLETED','FAILED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS cij_project_idx  ON contact_import_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cij_running_idx  ON contact_import_jobs(status) WHERE status IN ('PENDING','PARSING','RUNNING');

-- Per-row error log (sampled: first 1000 failures only)
CREATE TABLE IF NOT EXISTS contact_import_errors (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      UUID NOT NULL REFERENCES contact_import_jobs(id) ON DELETE CASCADE,
  row_num     INTEGER NOT NULL,
  raw_data    JSONB NOT NULL DEFAULT '{}',
  error_msg   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cie_job_idx ON contact_import_errors(job_id, row_num);

-- Upload presigned URL tokens (short-lived, maps to S3 key)
CREATE TABLE IF NOT EXISTS contact_import_upload_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  file_key    TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'text/csv',
  expires_at  TIMESTAMPTZ NOT NULL,
  used        BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ciut_project_idx ON contact_import_upload_tokens(project_id, expires_at);
-- Per-contact channel opt-in state with per-channel frequency cap +
-- quiet-hours override. Drives the preference center hosted page.

CREATE TABLE contact_channel_preferences (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL,
  project_id          UUID          NOT NULL,
  contact_id          UUID          NOT NULL,
  channel             VARCHAR(20)   NOT NULL
                                    CHECK (channel IN
                                      ('EMAIL','SMS','WHATSAPP','PUSH',
                                       'VOICE','RCS','IN_APP')),
  opted_in            BOOLEAN       NOT NULL DEFAULT TRUE,
  frequency_cap_day   SMALLINT,     -- max sends per calendar day (NULL = unlimited)
  quiet_start         TIME,         -- local-time quiet window start
  quiet_end           TIME,         -- local-time quiet window end
  timezone            VARCHAR(60),  -- IANA tz, used to evaluate quiet window
  opted_in_at         TIMESTAMPTZ,
  opted_out_at        TIMESTAMPTZ,
  source              VARCHAR(60),  -- 'preference-page' | 'api' | 'import'
  metadata_json       JSONB,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id, contact_id, channel)
);

CREATE INDEX ON contact_channel_preferences (tenant_id, project_id, contact_id);
CREATE INDEX ON contact_channel_preferences (tenant_id, project_id, channel, opted_in);

-- ------------------------------------------------------------------ --

CREATE TABLE contact_preference_history (
  id            UUID DEFAULT gen_random_uuid(),
  tenant_id     UUID        NOT NULL,
  preference_id UUID        NOT NULL
                            REFERENCES contact_channel_preferences(id)
                            ON DELETE CASCADE,
  changed_field VARCHAR(40) NOT NULL,
  old_value     TEXT,
  new_value     TEXT,
  changed_by    VARCHAR(60),
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, changed_at)
) PARTITION BY RANGE (changed_at);

CREATE TABLE contact_preference_history_default
  PARTITION OF contact_preference_history DEFAULT;

CREATE INDEX ON contact_preference_history (tenant_id, preference_id, changed_at DESC);

-- ------------------------------------------------------------------ --
-- One-time tokens for the hosted preference-center page link.
-- Emailed to contacts; expires 7 days after issue.

CREATE TABLE preference_page_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  project_id  UUID        NOT NULL,
  contact_id  UUID        NOT NULL,
  token       VARCHAR(64) UNIQUE NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON preference_page_tokens (token) WHERE used_at IS NULL;
CREATE INDEX ON preference_page_tokens (tenant_id, contact_id);
-- Sweep index for expired unused tokens
CREATE INDEX ON preference_page_tokens (expires_at) WHERE used_at IS NULL;
-- Contact identity hub: unified recipient record across all channels.
-- One contact = one real person/entity; multiple channel identifiers
-- (email, phone, WhatsApp, social handles) hang off the same row.
-- Segmentation, consent, timeline, and cascade preferences all FK here.

CREATE TABLE contacts (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  external_id       VARCHAR(255),         -- caller-supplied stable ID
  email             VARCHAR(320),
  email_verified    BOOLEAN       NOT NULL DEFAULT FALSE,
  phone_e164        VARCHAR(20),
  phone_verified    BOOLEAN       NOT NULL DEFAULT FALSE,
  whatsapp_e164     VARCHAR(20),
  first_name        VARCHAR(100),
  last_name         VARCHAR(100),
  full_name         VARCHAR(200),         -- denormalised, updated on write
  locale            VARCHAR(10),
  timezone          VARCHAR(60),
  avatar_url        TEXT,
  attributes        JSONB         NOT NULL DEFAULT '{}',
  tags              TEXT[]        NOT NULL DEFAULT '{}',
  unsubscribed      BOOLEAN       NOT NULL DEFAULT FALSE,
  unsubscribed_at   TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

-- Project-scoped unique constraints (soft-deleted rows excluded)
CREATE UNIQUE INDEX contacts_email_unique
  ON contacts (tenant_id, project_id, lower(email))
  WHERE deleted_at IS NULL AND email IS NOT NULL;

CREATE UNIQUE INDEX contacts_phone_unique
  ON contacts (tenant_id, project_id, phone_e164)
  WHERE deleted_at IS NULL AND phone_e164 IS NOT NULL;

CREATE UNIQUE INDEX contacts_external_id_unique
  ON contacts (tenant_id, project_id, external_id)
  WHERE deleted_at IS NULL AND external_id IS NOT NULL;

CREATE INDEX ON contacts (tenant_id, project_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX ON contacts (tenant_id, project_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- GIN index for JSONB attribute queries ("find all contacts where tier = VIP")
CREATE INDEX ON contacts USING GIN (attributes)
  WHERE deleted_at IS NULL;

-- Full-name tsvector for keyword search
CREATE INDEX ON contacts USING GIN (
  to_tsvector('english', coalesce(full_name,'') || ' ' || coalesce(email,''))
) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE contact_lists (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  project_id  UUID        NOT NULL,
  name        VARCHAR(120) NOT NULL,
  description VARCHAR(280),
  contact_count INT       NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);

CREATE INDEX ON contact_lists (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE contact_list_members (
  list_id    UUID        NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
  contact_id UUID        NOT NULL REFERENCES contacts(id)      ON DELETE CASCADE,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, contact_id)
);

CREATE INDEX ON contact_list_members (contact_id);
-- Custom contact tags.
--
-- The Contact row already has free-form `attributesJson` for unbounded
-- key/value pairs. Tags are different — they're a *first-class*
-- categorical label set scoped to the project, with cardinality
-- constraints + an inverted index so "give me every contact tagged
-- VIP" is a single index lookup.
--
-- Two tables: the tag dictionary (the per-project list of allowed
-- tags + their colors / descriptions) and the join table that maps
-- contacts to tags. We use a join table instead of a `tags TEXT[]`
-- column on Contact because:
--
--   1. Tag rename / delete becomes a single UPDATE, not a scan over
--      every Contact row.
--   2. Audit log captures "tag X applied to contact Y" cleanly via
--      INSERT-time triggers without trawling array diffs.
--   3. Bulk-tag operations stream as set-based SQL.

CREATE TABLE IF NOT EXISTS contact_tags (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Slug + display name. The slug is what segments + workflows
    -- reference; the display name is what the operator sees.
    slug            TEXT NOT NULL,
    display_name    TEXT NOT NULL,
    description     TEXT,
    color           TEXT,                                     -- '#hex' or named
    -- "auto" tags are applied by automation (an AI auto-tagger or a
    -- workflow); "manual" tags are operator-applied. We split because
    -- the dashboard's bulk-untag often wants to "untag everything
    -- auto-applied to clear a stale label".
    kind            TEXT NOT NULL DEFAULT 'manual'
                    CHECK (kind IN ('manual','auto')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, slug)
);

CREATE INDEX IF NOT EXISTS contact_tags_project_idx
    ON contact_tags (project_id);

CREATE TABLE IF NOT EXISTS contact_tag_assignments (
    contact_id      UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    tag_id          UUID NOT NULL REFERENCES contact_tags(id) ON DELETE CASCADE,
    -- Source: who/what applied the tag. Useful for the audit view.
    applied_by_kind TEXT NOT NULL DEFAULT 'OPERATOR'
                    CHECK (applied_by_kind IN ('OPERATOR','WORKFLOW','AGENT','IMPORT')),
    applied_by_id   UUID,
    applied_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (contact_id, tag_id)
);

-- Reverse-lookup: "every contact with this tag" is a single scan of
-- the partition; "every tag for this contact" reuses the PK.
CREATE INDEX IF NOT EXISTS contact_tag_assignments_tag_idx
    ON contact_tag_assignments (tag_id);
-- Duplicate, merged into _seed_contact_timeline.sql
-- Duplicate, merged into _seed_contact_timeline.sql
-- Cross-channel activity timeline per contact (append-only)
CREATE TABLE IF NOT EXISTS contact_timeline_events (
  id            UUID DEFAULT gen_random_uuid(),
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
  PRIMARY KEY (id, occurred_at),
  CONSTRAINT ctl_actor_ck CHECK (actor_type IN ('SYSTEM','AGENT','CONTACT','AUTOMATION'))
) PARTITION BY RANGE (occurred_at);
CREATE TABLE IF NOT EXISTS contact_timeline_events_default PARTITION OF contact_timeline_events DEFAULT;

CREATE INDEX IF NOT EXISTS ctl_contact_occurred_idx ON contact_timeline_events(contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ctl_project_occurred_idx ON contact_timeline_events(project_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ctl_event_type_idx        ON contact_timeline_events(event_type, occurred_at DESC);

-- Pinned / bookmarked timeline events (agents can highlight key moments)
CREATE TABLE IF NOT EXISTS contact_timeline_pins (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    UUID NOT NULL,
  pinned_by   UUID NOT NULL,               -- agent user ID
  note        TEXT,
  pinned_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, pinned_by)
);
CREATE INDEX IF NOT EXISTS ctl_pins_event_idx ON contact_timeline_pins(event_id);
-- Internal operator notes on conversations.
--
-- Notes are visible to anyone with VIEWER+ on the project but never to
-- the customer. Useful for hand-offs ("Asked for refund — check with
-- billing"), context dumps, and at-mentioning teammates.
--
-- We deliberately keep them on a separate table from MessageEvent so
-- "rebuild the timeline" reads remain a single-table scan; notes are
-- joined in by the inbox renderer.

CREATE TABLE IF NOT EXISTS conversation_notes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    author_id       UUID NOT NULL,
    -- Up to 8 KB of markdown — anything longer is asking for a Notion page.
    body            TEXT NOT NULL,
    -- @mention targets, deduped, looked up by team membership at write time.
    mention_user_ids UUID[] NOT NULL DEFAULT '{}',
    -- "Pinned" notes float to the top of the conversation pane.
    pinned          BOOLEAN NOT NULL DEFAULT FALSE,
    edited_at       TIMESTAMPTZ,
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_notes_conversation_idx
    ON conversation_notes (conversation_id, created_at DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS conversation_notes_mentions_idx
    ON conversation_notes USING GIN (mention_user_ids)
    WHERE deleted_at IS NULL;
-- Conversation reassignment history.
--
-- Every change of who-owns-this-conversation gets a row here. Distinct
-- from `agent_conversation_assignments` (which tracks the active
-- assignment for the round-robin assigner): this is the *audit*
-- timeline a manager opens after a customer escalates "I keep getting
-- bounced between people".
--
-- Reasons are a small enum. The dashboard's hand-off button forces a
-- pick. We deliberately don't accept free-text reasons because the
-- value of this table comes from being able to roll up "Tier-1 → Tier-2
-- escalations spike on Mondays" without an NLP pass over reason text.

CREATE TABLE IF NOT EXISTS conversation_reassignments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    -- Who/what handed it off; who/what picked it up.
    from_kind       TEXT NOT NULL
                    CHECK (from_kind IN ('AGENT','TEAM','QUEUE','AI','UNASSIGNED')),
    from_id         UUID,                                   -- userId / teamId / null for queue
    to_kind         TEXT NOT NULL
                    CHECK (to_kind IN ('AGENT','TEAM','QUEUE','AI','UNASSIGNED')),
    to_id           UUID,
    -- Why. Forced enum so analytics roll up cleanly.
    reason          TEXT NOT NULL CHECK (reason IN (
                      'EOD_HANDOFF',
                      'OUT_OF_OFFICE',
                      'ESCALATION',
                      'SPECIALTY_REQUIRED',
                      'CUSTOMER_REQUEST',
                      'AUTO_ROUND_ROBIN',
                      'AI_LOW_CONFIDENCE',
                      'WORKFLOW',
                      'POLICY'
                    )),
    notes           TEXT,                                   -- optional free-form
    -- The actor that triggered this. NULL for system-driven moves.
    actor_id        UUID,
    actor_kind      TEXT NOT NULL DEFAULT 'OPERATOR'
                    CHECK (actor_kind IN ('OPERATOR','SYSTEM','WORKFLOW','AI')),
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_reassignments_conversation_idx
    ON conversation_reassignments (conversation_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS conversation_reassignments_project_recent_idx
    ON conversation_reassignments (project_id, occurred_at DESC);
-- Conversation SLA policies and breach tracking.
--
-- Support teams need contractual response-time guarantees:
--   • First response SLA: reply within N minutes of a new conversation.
--   • Resolution SLA: close within N hours.
--   • Per-priority overrides: VIP contacts or high-severity tickets get
--     tighter windows.
--
-- The SLA engine evaluates conversations continuously (triggered by
-- conversation-state events from Kafka) and writes breach records when
-- a deadline passes. Dashboard charts SLA compliance by period, channel,
-- team, and agent. Escalation rules define what happens on breach:
-- notify a Slack channel, reassign to a senior agent, send an auto-reply.

CREATE TABLE IF NOT EXISTS conversation_sla_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    -- 'HIGH' | 'MEDIUM' | 'LOW' | 'DEFAULT'
    priority        TEXT NOT NULL DEFAULT 'DEFAULT'
        CHECK (priority IN ('HIGH','MEDIUM','LOW','DEFAULT')),
    -- Channel this policy applies to (NULL = all channels).
    channel         TEXT,
    -- First response window in minutes (NULL = not tracked).
    first_response_minutes INTEGER,
    -- Next response window (for ongoing threads).
    next_response_minutes  INTEGER,
    -- Resolution window in hours.
    resolution_hours       INTEGER,
    -- Business hours only? If TRUE, clock pauses outside business_hours_json.
    business_hours_only    BOOLEAN NOT NULL DEFAULT FALSE,
    -- {start: "09:00", end: "18:00", days: [1,2,3,4,5], timezone: "Asia/Kolkata"}
    business_hours_json    JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_policies_tenant_idx
    ON conversation_sla_policies (tenant_id, project_id, enabled);

-- Per-conversation SLA deadlines, set when the conversation is created
-- or its priority changes. One active row per conversation per SLA type.
CREATE TABLE IF NOT EXISTS conversation_sla_deadlines (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL,
    tenant_id       UUID NOT NULL,
    policy_id       UUID NOT NULL REFERENCES conversation_sla_policies(id) ON DELETE CASCADE,
    -- 'FIRST_RESPONSE' | 'NEXT_RESPONSE' | 'RESOLUTION'
    sla_type        TEXT NOT NULL
        CHECK (sla_type IN ('FIRST_RESPONSE','NEXT_RESPONSE','RESOLUTION')),
    -- When the deadline fires.
    due_at          TIMESTAMPTZ NOT NULL,
    -- 'PENDING' | 'MET' | 'BREACHED' | 'PAUSED' | 'CANCELLED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','MET','BREACHED','PAUSED','CANCELLED')),
    -- When it was actually resolved (met) or the breach was recorded.
    resolved_at     TIMESTAMPTZ,
    -- Net clock time remaining when paused (for business-hours support).
    paused_remaining_ms BIGINT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_deadlines_due_idx
    ON conversation_sla_deadlines (due_at ASC)
    WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS conversation_sla_deadlines_conv_idx
    ON conversation_sla_deadlines (conversation_id, sla_type, status);

-- Breach events — written when status transitions to BREACHED.
CREATE TABLE IF NOT EXISTS conversation_sla_breaches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deadline_id     UUID NOT NULL REFERENCES conversation_sla_deadlines(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    tenant_id       UUID NOT NULL,
    policy_id       UUID NOT NULL,
    sla_type        TEXT NOT NULL,
    -- How far past the deadline the breach was detected (ms).
    overdue_ms      BIGINT NOT NULL DEFAULT 0,
    -- Assigned agent at time of breach.
    agent_id        UUID,
    breached_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_breaches_tenant_idx
    ON conversation_sla_breaches (tenant_id, breached_at DESC);

-- Escalation rules: what to do when a deadline is about to breach.
CREATE TABLE IF NOT EXISTS conversation_sla_escalations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_id       UUID NOT NULL REFERENCES conversation_sla_policies(id) ON DELETE CASCADE,
    sla_type        TEXT NOT NULL,
    -- Fire when remaining time <= warn_minutes_before.
    warn_minutes_before  INTEGER NOT NULL DEFAULT 10,
    -- Actions: comma-separated list of targets.
    -- 'NOTIFY_ASSIGNEE' | 'NOTIFY_SUPERVISOR' | 'REASSIGN' | 'AUTO_REPLY' | 'WEBHOOK'
    actions         TEXT[] NOT NULL DEFAULT '{}',
    -- For REASSIGN: target team or agent.
    reassign_to_team_id UUID,
    -- For AUTO_REPLY: template to send.
    auto_reply_template_id UUID,
    -- For WEBHOOK: webhook endpoint ID.
    webhook_id      UUID,
    -- BREACH escalations fire after the deadline has passed.
    on_breach       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_escalations_policy_idx
    ON conversation_sla_escalations (policy_id, sla_type);
-- Conversation threading: groups inbound + outbound messages for one
-- contact across channels into a single support thread. All channels
-- normalise into this model; the agent UI shows one thread regardless
-- of whether the contact replied via email, WhatsApp, or SMS.

CREATE TABLE conversations (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  contact_id      UUID,                      -- NULL on anonymous inbounds
  external_id     VARCHAR(255),              -- e.g. Meta thread_id
  channel         VARCHAR(20)   NOT NULL
                                CHECK (channel IN
                                  ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                   'PUSH','IN_APP','SOCIAL_DM')),
  status          VARCHAR(20)   NOT NULL DEFAULT 'OPEN'
                                CHECK (status IN
                                  ('OPEN','PENDING','SNOOZED','RESOLVED','ARCHIVED')),
  priority        SMALLINT      NOT NULL DEFAULT 0,  -- 0=normal, 1=urgent, 2=critical
  subject         VARCHAR(255),
  assignee_id     UUID,                      -- agent user ID
  team_id         UUID,
  first_message_at TIMESTAMPTZ,
  last_message_at  TIMESTAMPTZ,
  resolved_at     TIMESTAMPTZ,
  snoozed_until   TIMESTAMPTZ,
  contact_waiting_since TIMESTAMPTZ,        -- for SLA first-response timer
  metadata_json   JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON conversations (tenant_id, project_id, status, last_message_at DESC);
CREATE INDEX ON conversations (tenant_id, project_id, contact_id, created_at DESC)
  WHERE contact_id IS NOT NULL;
CREATE INDEX ON conversations (tenant_id, project_id, assignee_id, status)
  WHERE assignee_id IS NOT NULL;
CREATE INDEX ON conversations (tenant_id, project_id, team_id, status)
  WHERE team_id IS NOT NULL;
-- SLA timer queries
CREATE INDEX ON conversations (contact_waiting_since)
  WHERE contact_waiting_since IS NOT NULL AND status = 'OPEN';
-- Snoozed wakeup sweep
CREATE INDEX ON conversations (snoozed_until)
  WHERE status = 'SNOOZED' AND snoozed_until IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE conversation_messages (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID          NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       UUID          NOT NULL,
  message_id      UUID,                      -- FK to messages table
  direction       VARCHAR(10)   NOT NULL
                                CHECK (direction IN ('INBOUND','OUTBOUND')),
  kind            VARCHAR(20)   NOT NULL DEFAULT 'MESSAGE'
                                CHECK (kind IN ('MESSAGE','NOTE','ACTIVITY','HANDOFF')),
  author_id       UUID,                      -- NULL = customer / system
  author_type     VARCHAR(20)   NOT NULL DEFAULT 'CONTACT'
                                CHECK (author_type IN ('CONTACT','AGENT','AI','SYSTEM')),
  body            TEXT,
  body_html       TEXT,
  attachments     JSONB,
  is_private      BOOLEAN       NOT NULL DEFAULT FALSE,  -- agent internal notes
  sent_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON conversation_messages (conversation_id, sent_at ASC);
CREATE INDEX ON conversation_messages (tenant_id, sent_at DESC);

-- ------------------------------------------------------------------ --
-- Status audit trail for compliance and SLA evidence.

CREATE TABLE conversation_status_log (
  id              UUID DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  tenant_id       UUID NOT NULL,
  old_status      VARCHAR(20),
  new_status      VARCHAR(20) NOT NULL,
  changed_by_id   UUID,
  changed_by_type VARCHAR(20) NOT NULL DEFAULT 'AGENT',
  reason          VARCHAR(280),
  changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, changed_at)
) PARTITION BY RANGE (changed_at);

CREATE TABLE conversation_status_log_default
  PARTITION OF conversation_status_log DEFAULT;

CREATE INDEX ON conversation_status_log (tenant_id, conversation_id, changed_at DESC);
-- Conversation transfers between agents / queues / teams.
--
-- Inbound conversations get assigned to either a human agent or an AI
-- agent. Transferring mid-conversation is constant — "this is a billing
-- question, transfer to the billing queue", "I need to step out, hand
-- off to Alice", "the customer asked for a human, hand off from AI to
-- next available". We track the full transfer chain so support leads
-- can see "this thread bounced 4 times before it resolved" and tune
-- their routing.
--
-- Each transfer captures source + destination + reason + acceptance
-- state, plus an optional warm-handoff note from the transferring
-- agent to the receiver.

CREATE TABLE IF NOT EXISTS conversation_transfers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    -- Source — exactly one of agent / ai / queue is set.
    source_kind     TEXT NOT NULL CHECK (source_kind IN ('AGENT','AI','QUEUE','SYSTEM')),
    source_id       UUID,
    -- Destination.
    target_kind     TEXT NOT NULL CHECK (target_kind IN ('AGENT','AI','QUEUE')),
    target_id       UUID,
    -- 'BILLING','TECH_SUPPORT','HUMAN_REQUEST','LOW_CONFIDENCE',
    -- 'OUT_OF_HOURS','BREAK','OUTSIDE_SKILLSET','CUSTOM'.
    reason          TEXT NOT NULL,
    -- Free-form note from the transferring agent to the receiver — the
    -- "warm handoff". Capped at 2000 chars in service code.
    handoff_note    TEXT,
    -- 'PENDING' (queued for accept) | 'ACCEPTED' | 'REJECTED' (target
    -- bounced back) | 'EXPIRED' (timed out waiting for an agent to grab).
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACCEPTED','REJECTED','EXPIRED')),
    -- Latency from issued → accepted. Powers the "transfers SLA" view.
    accepted_in_ms  INTEGER,
    rejection_reason TEXT,
    -- Who actioned the accept/reject (so a rejection is auditable to a
    -- specific agent and the chain attribution stays clean).
    actioned_by     UUID,
    initiated_by    UUID,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS conversation_transfers_conv_idx
    ON conversation_transfers (conversation_id, issued_at);
CREATE INDEX IF NOT EXISTS conversation_transfers_pending_idx
    ON conversation_transfers (target_kind, target_id, issued_at)
    WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS conversation_transfers_tenant_idx
    ON conversation_transfers (tenant_id, issued_at DESC);
-- Conversion funnel tracking.
--
-- Marketers want to model "did the recipient go all the way from
-- received → opened → clicked → converted" and surface drop-off at
-- each stage. We let each funnel define an ordered list of steps;
-- each step is a predicate over the platform's event stream
-- (delivered, opened, clicked, replied, converted via custom POST,
-- etc). The rollup answers "of N recipients who entered step 1, how
-- many reached step 2/3/4?".
--
-- We persist:
--   conversion_funnels        — definition (steps as JSONB array)
--   conversion_funnel_runs    — per-campaign / per-time-window
--                               materialization
--   conversion_funnel_results — per-step counts (and dropoff% computed
--                               at read time)
--
-- The worker rolls events into a per-recipient progress table
-- (`funnel_progress`) — once a recipient hits a step, that's their
-- furthest step. Re-running the same window is idempotent.

CREATE TABLE IF NOT EXISTS conversion_funnels (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Array of step definitions. Each step:
    --   { id: 'sent', label: 'Message sent', match: { event: 'message.sent' } }
    --   { id: 'open', label: 'Opened',       match: { event: 'message.opened' } }
    --   { id: 'click', label: 'Clicked link', match: { event: 'message.clicked',
    --                                                  linkUrlPrefix: '/checkout' } }
    --   { id: 'convert', label: 'Purchased', match: { event: 'custom.conversion',
    --                                                 propertyEquals: { sku: '...' } } }
    steps           JSONB NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS conversion_funnels_project_idx
    ON conversion_funnels (tenant_id, project_id, enabled);

CREATE TABLE IF NOT EXISTS conversion_funnel_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    funnel_id       UUID NOT NULL REFERENCES conversion_funnels(id) ON DELETE CASCADE,
    -- Optional campaign scope; NULL = "all sends in the window".
    campaign_id     UUID,
    window_start    TIMESTAMPTZ NOT NULL,
    window_end      TIMESTAMPTZ NOT NULL,
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED')),
    entrants        BIGINT NOT NULL DEFAULT 0,
    triggered_by    UUID,
    error_message   TEXT,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversion_funnel_runs_funnel_idx
    ON conversion_funnel_runs (funnel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS conversion_funnel_results (
    run_id          UUID NOT NULL REFERENCES conversion_funnel_runs(id) ON DELETE CASCADE,
    step_id         TEXT NOT NULL,
    step_index      INTEGER NOT NULL,
    reached_count   BIGINT NOT NULL DEFAULT 0,
    median_time_to_step_ms BIGINT,
    PRIMARY KEY (run_id, step_index)
);
-- Cost anomaly history.
--
-- One row per (tenant, project, channel, hour) anomaly. The hourly
-- sweep upserts on the unique key so a catch-up run after worker
-- downtime never produces duplicates.

CREATE TABLE IF NOT EXISTS cost_anomalies (
    tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id          UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel             TEXT NOT NULL,
    hour                TIMESTAMPTZ NOT NULL,
    observed_micros     BIGINT NOT NULL,
    baseline_median_micros BIGINT NOT NULL,
    baseline_mad_micros BIGINT NOT NULL,
    z_score             NUMERIC(8, 3) NOT NULL,
    severity            TEXT NOT NULL CHECK (severity IN ('INFO','WARN','CRITICAL')),
    detail              TEXT NOT NULL,
    notified            BOOLEAN NOT NULL DEFAULT FALSE,
    detected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, project_id, channel, hour)
);

CREATE INDEX IF NOT EXISTS cost_anomalies_recent_idx
    ON cost_anomalies (tenant_id, hour DESC);
CREATE INDEX IF NOT EXISTS cost_anomalies_unnotified_idx
    ON cost_anomalies (severity, detected_at)
    WHERE notified = FALSE;
-- Daily CSAT / NPS aggregate rollup.
-- Updated by a background worker; idempotent via ON CONFLICT.

CREATE TABLE IF NOT EXISTS csat_daily (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID         NOT NULL,
  project_id      UUID         NOT NULL,
  day             DATE         NOT NULL,
  channel         VARCHAR(20),
  agent_id        UUID,
  csat_responses  INT          NOT NULL DEFAULT 0,
  csat_score_avg  NUMERIC(5,2),
  nps_responses   INT          NOT NULL DEFAULT 0,
  nps_score       NUMERIC(5,2),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT csat_daily_tenant_project_day_channel_agent_key UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, day, channel, agent_id)
);

CREATE INDEX IF NOT EXISTS csat_daily_tenant_day_idx
  ON csat_daily (tenant_id, project_id, day DESC);
-- CSAT / NPS post-conversation feedback rollup.
--
-- `surveys` exists for general-purpose surveys; this is the narrower,
-- automatically-fired feedback that goes out after a conversation
-- closes. We track one response per (conversation, kind) so a customer
-- can't submit a 1-star + a 5-star for the same chat. Aggregations are
-- precomputed daily/weekly/monthly so the dashboard renders instantly.
--
-- Two scales are first-class:
--   CSAT  — 1..5 thumbs-up scale (5 = very satisfied)
--   NPS   — 0..10, rolled up as %promoters - %detractors
--
-- Optional free-form `comment` field surfaces in a "what people are
-- saying" panel; the inbound-classifier service can post-process it for
-- sentiment, intent, and topic tagging.

CREATE TABLE IF NOT EXISTS csat_responses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    agent_id        UUID,
    channel         TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('CSAT','NPS')),
    score           SMALLINT NOT NULL,
    comment         TEXT,
    -- 'EMAIL','SMS','IN_APP','VOICE_DTMF'.
    submitted_via   TEXT NOT NULL,
    -- Latency from conversation close → response submitted. Helps spot
    -- when reminders move the needle.
    response_seconds INTEGER,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, kind),
    CHECK (
      (kind = 'CSAT' AND score BETWEEN 1 AND 5) OR
      (kind = 'NPS'  AND score BETWEEN 0 AND 10)
    )
);

CREATE INDEX IF NOT EXISTS csat_responses_tenant_idx
    ON csat_responses (tenant_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS csat_responses_agent_idx
    ON csat_responses (agent_id, submitted_at DESC) WHERE agent_id IS NOT NULL;


-- CSV column-mapping templates for bulk imports.
--
-- The `bulk` module accepts a CSV of contacts or messages. The hard part for
-- non-technical operators is mapping the CSV's arbitrary column headers to
-- Com0's canonical field names ("Email Address" → email, "Cell" → phone,
-- "First" → firstName).
--
-- This table stores *named mapping templates* a user can create once and
-- reuse across uploads — "Salesforce export", "Mailchimp list", etc.  The
-- inference engine auto-suggests a template when it detects a familiar header
-- fingerprint.

CREATE TABLE IF NOT EXISTS csv_mappings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'CONTACT' | 'MESSAGE' — which import type this mapping targets.
    target_type     TEXT NOT NULL CHECK (target_type IN ('CONTACT','MESSAGE')),
    -- JSON object: { csvHeader: canonicalField }.
    -- canonicalField can be a dot-path for nested fields ("address.city")
    -- or a special transform hint ("phone:e164", "date:iso8601").
    column_map      JSONB NOT NULL,
    -- Which headers were present when this mapping was saved. Used to
    -- compute the fingerprint for auto-suggest.
    source_headers  TEXT[] NOT NULL,
    last_used_at    TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS csv_mappings_tenant_idx
    ON csv_mappings (tenant_id, target_type, created_at DESC);
-- Per-project custom fields.
--
-- Contacts and messages have canonical built-in columns (email, phone,
-- first_name, etc.). Every customer also wants to attach their own
-- domain-specific fields — "subscription tier", "VIN", "policy
-- number". We let projects define a schema of custom fields and store
-- the values as JSONB on the relevant resource.
--
-- Schema is per (project, resource_type). Values live in JSONB columns
-- already present on the resource tables (contacts.metadata,
-- messages.metadata). This service is the type registry + validator.

CREATE TABLE IF NOT EXISTS custom_field_schemas (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- 'CONTACT','MESSAGE','CONVERSATION','TEMPLATE'.
    resource_type   TEXT NOT NULL CHECK (resource_type IN
        ('CONTACT','MESSAGE','CONVERSATION','TEMPLATE')),
    -- snake_case identifier the API + dashboard use.
    key             TEXT NOT NULL,
    -- Human-readable label shown in the editor.
    label           TEXT NOT NULL,
    description     TEXT,
    -- 'STRING','NUMBER','BOOLEAN','DATE','EMAIL','PHONE','URL',
    -- 'ENUM','MULTI_ENUM','JSON'.
    kind            TEXT NOT NULL CHECK (kind IN
        ('STRING','NUMBER','BOOLEAN','DATE','EMAIL','PHONE','URL','ENUM','MULTI_ENUM','JSON')),
    -- For ENUM / MULTI_ENUM: the allowed values list.
    -- For NUMBER: { min, max, step }.
    -- For STRING / URL: { maxLength, pattern }.
    constraints     JSONB NOT NULL DEFAULT '{}',
    required        BOOLEAN NOT NULL DEFAULT FALSE,
    -- Whether the field shows up in the import-mapper auto-suggest.
    indexed         BOOLEAN NOT NULL DEFAULT FALSE,
    -- Whether the field is treated as PII for DSR / encryption purposes.
    pii             BOOLEAN NOT NULL DEFAULT FALSE,
    -- Display order in the editor.
    display_order   INTEGER NOT NULL DEFAULT 100,
    -- Archived fields hide from the editor but values are preserved.
    archived        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (project_id, resource_type, key)
);

CREATE INDEX IF NOT EXISTS custom_field_schemas_lookup_idx
    ON custom_field_schemas (project_id, resource_type, archived);
-- Tenant-initiated data export pipeline.
--
-- Tenants can export any combination of: contacts, messages, conversations,
-- audit-log, suppression-list, DNC-block-events, billing-records. The export
-- worker streams from Postgres (and ClickHouse for analytics data) into
-- newline-delimited JSON or CSV, encrypts with the tenant's DEK, uploads to
-- either the Com0-managed S3 bucket or the tenant's own bucket/SFTP. DSR
-- pipelines use this same machinery for GDPR "right of access" responses.
--
-- Schedules (recurring exports) are separate rows so ops dashboards can see
-- "this tenant has a nightly contact export → S3" without polluting the
-- one-time-export history.

CREATE TABLE IF NOT EXISTS data_exports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,               -- null = tenant-wide
    -- 'CONTACTS' | 'MESSAGES' | 'CONVERSATIONS' | 'AUDIT' | 'SUPPRESSION'
    -- | 'BILLING' | 'DNC_EVENTS' | 'FULL' (all of the above zipped together)
    export_type     TEXT NOT NULL
        CHECK (export_type IN
            ('CONTACTS','MESSAGES','CONVERSATIONS','AUDIT','SUPPRESSION',
             'BILLING','DNC_EVENTS','FULL')),
    -- 'CSV' | 'NDJSON'
    format          TEXT NOT NULL DEFAULT 'NDJSON'
        CHECK (format IN ('CSV','NDJSON')),
    -- Optional date filter for message/audit data.
    date_from       TIMESTAMPTZ,
    date_to         TIMESTAMPTZ,
    -- Where to deliver.
    -- 'COM0_S3' | 'TENANT_S3' | 'SFTP' | 'GCS' | 'AZURE_BLOB'
    destination     TEXT NOT NULL DEFAULT 'COM0_S3'
        CHECK (destination IN ('COM0_S3','TENANT_S3','SFTP','GCS','AZURE_BLOB')),
    -- Encrypted destination credentials (envelope, platform KEK).
    destination_config_enc TEXT,
    -- Whether the export is encrypted with tenant DEK at rest.
    encrypt         BOOLEAN NOT NULL DEFAULT TRUE,
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'EXPIRED'
    status          TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','EXPIRED')),
    -- How the export was triggered.
    -- 'MANUAL' | 'SCHEDULE' | 'DSR'
    trigger         TEXT NOT NULL DEFAULT 'MANUAL'
        CHECK (trigger IN ('MANUAL','SCHEDULE','DSR')),
    schedule_id     UUID,               -- back-ref to data_export_schedules
    -- Progress tracking.
    rows_exported   BIGINT,
    bytes_written   BIGINT,
    error_message   TEXT,
    -- Signed download URL (COM0_S3 destination only), expires after 7 days.
    download_url    TEXT,
    download_url_expires_at TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- DSR link: the DSR request ID that triggered this export.
    dsr_request_id  UUID,
    requested_by    UUID,               -- tenant_member or api_key
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_exports_tenant_status_idx
    ON data_exports (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS data_exports_queued_idx
    ON data_exports (created_at ASC) WHERE status = 'QUEUED';

-- Per-export file parts (large exports are split into chunks).
CREATE TABLE IF NOT EXISTS data_export_files (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    export_id       UUID NOT NULL REFERENCES data_exports(id) ON DELETE CASCADE,
    -- Part index (1-based).
    part_num        INTEGER NOT NULL,
    -- S3 key or SFTP path.
    storage_key     TEXT NOT NULL,
    bytes           BIGINT,
    rows            BIGINT,
    checksum_sha256 TEXT,
    uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_export_files_export_idx
    ON data_export_files (export_id, part_num);

-- Recurring export schedules.
CREATE TABLE IF NOT EXISTS data_export_schedules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    name            TEXT NOT NULL,
    export_type     TEXT NOT NULL,
    format          TEXT NOT NULL DEFAULT 'NDJSON',
    destination     TEXT NOT NULL DEFAULT 'COM0_S3',
    destination_config_enc TEXT,
    encrypt         BOOLEAN NOT NULL DEFAULT TRUE,
    -- cron expression in UTC.
    cron_expression TEXT NOT NULL,
    -- Lookback window for incremental exports ('P1D' = last 24h).
    lookback_period TEXT NOT NULL DEFAULT 'P1D',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at     TIMESTAMPTZ,
    last_run_status TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_export_schedules_tenant_enabled_idx
    ON data_export_schedules (tenant_id) WHERE enabled = TRUE;
-- Daily deflection / AI-handoff aggregate rollup.
-- Populated incrementally from deflection_events by a background job.

CREATE TABLE IF NOT EXISTS deflection_daily (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID         NOT NULL,
  project_id          UUID         NOT NULL,
  day                 DATE         NOT NULL,
  channel             VARCHAR(20),
  agent_id            UUID,
  auto_resolved       INT          NOT NULL DEFAULT 0,
  handed_off          INT          NOT NULL DEFAULT 0,
  abandoned           INT          NOT NULL DEFAULT 0,
  total_handled       INT          NOT NULL DEFAULT 0,
  cost_cents          BIGINT       NOT NULL DEFAULT 0,
  avg_handle_time_ms  INT,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CONSTRAINT deflection_daily_tenant_project_day_channel_agent_key UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, day, channel, agent_id)
);

CREATE INDEX IF NOT EXISTS deflection_daily_tenant_day_idx
  ON deflection_daily (tenant_id, project_id, day DESC);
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


-- Deploy hooks — receive CI/CD deploy events from GitHub/GitLab/Vercel/etc.
--
-- Customers integrate their CI pipeline with Com0 via a registered
-- incoming webhook. On every successful deploy they POST the event here;
-- we record it and can trigger configurable actions:
--
--   • Auto-disable/re-enable channels during a maintenance window.
--   • Emit a "deployment" audit entry so operators can correlate a
--     message-delivery regression with "the deploy at 14:32".
--   • Notify a Slack channel (or a Com0 channel — dogfood it).
--   • Invalidate the suppression-list cache (common after a DB migration).
--
-- The hook is verified via HMAC-SHA256 over the raw request body using a
-- per-registration secret (same signing convention as our outbound
-- webhooks so customers can use our SDK's verifyWebhook() helper).

CREATE TABLE IF NOT EXISTS deploy_hooks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'GITHUB' | 'GITLAB' | 'VERCEL' | 'BITBUCKET' | 'GENERIC'
    source          TEXT NOT NULL CHECK (
        source IN ('GITHUB','GITLAB','VERCEL','BITBUCKET','GENERIC')),
    -- HMAC-SHA256 signing secret (hashed at rest).
    secret_hash     TEXT NOT NULL,
    -- Optional comma-separated list of events to accept, e.g.
    -- "deployment.created,deployment.success". Empty = accept all.
    event_filter    TEXT[],
    -- What to do on a successful receive.
    actions_json    JSONB NOT NULL DEFAULT '[]',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS deploy_hook_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hook_id         UUID NOT NULL REFERENCES deploy_hooks(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    source          TEXT NOT NULL,
    -- Raw event type as reported by the source (e.g. "deployment.success").
    event_type      TEXT,
    payload_json    JSONB NOT NULL,
    signature_valid BOOLEAN NOT NULL,
    processed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Result of each configured action; array of {action, success, error?}
    action_results  JSONB NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS deploy_hook_events_hook_idx
    ON deploy_hook_events (hook_id, processed_at DESC);
CREATE INDEX IF NOT EXISTS deploy_hook_events_tenant_idx
    ON deploy_hook_events (tenant_id, processed_at DESC);
-- DLP (Data Loss Prevention) scanner for outbound content.
--
-- Customers want a guard that catches "we accidentally sent a credit
-- card number / SSN / customer's birth certificate" before it leaves
-- the platform. We ship a built-in catalog of common patterns
-- (PAN, SSN, AWS keys, JWT secrets, NHS numbers, etc.) plus per-tenant
-- custom rules.
--
-- The messaging pipeline calls `scan(body)` before dispatch:
--   • ALLOW — no hits, send normally.
--   • REDACT — replace matches with `***` and continue.
--   • BLOCK — refuse to send, surface a DLQ row with the hit kinds
--     so the operator can fix the template.
--
-- Hits are logged (without the matched value) for compliance evidence.

CREATE TABLE IF NOT EXISTS dlp_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    scope           TEXT NOT NULL CHECK (scope IN ('BUILTIN','TENANT')),
    name            TEXT NOT NULL,
    -- Regex applied case-insensitively. We never persist the regex hits
    -- themselves, only counts + a hash of the matched substring (for
    -- "same secret detected twice today" attribution).
    pattern         TEXT NOT NULL,
    -- 'PAN','SSN','AWS_KEY','JWT_SECRET','API_KEY','EMAIL','PHONE',
    -- 'PASSPORT','NHS','SIN','CUSTOM'.
    kind            TEXT NOT NULL,
    -- 'ALLOW' | 'REDACT' | 'BLOCK'. ALLOW = "we noticed but didn't
    -- act" (useful for dashboarding).
    action          TEXT NOT NULL CHECK (action IN ('ALLOW','REDACT','BLOCK')),
    -- Channels the rule applies to. '*' = all.
    channels        TEXT[] NOT NULL DEFAULT ARRAY['*']::TEXT[],
    -- Skip the rule when the recipient is a "trusted" address — e.g.,
    -- internal QA inbox. Free-form list of email/phone fragments.
    trusted_recipients TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, scope, name)
);

CREATE INDEX IF NOT EXISTS dlp_rules_active_idx
    ON dlp_rules (scope, enabled) WHERE enabled = TRUE;

-- Hit ledger — what triggered, when, what we did. Never stores the
-- actual matched text.
CREATE TABLE IF NOT EXISTS dlp_hits (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID,
    rule_id         UUID REFERENCES dlp_rules(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL,
    action_taken    TEXT NOT NULL CHECK (action_taken IN ('ALLOW','REDACT','BLOCK')),
    channel         TEXT NOT NULL,
    match_count     INTEGER NOT NULL,
    -- SHA-256 of the matched substring (truncated to first 16 chars).
    -- Useful for de-duping repeat-offender secrets without leaking them.
    match_digest    TEXT,
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS dlp_hits_tenant_idx
    ON dlp_hits (tenant_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS dlp_hits_kind_idx
    ON dlp_hits (kind, detected_at DESC);
-- Dead-letter queue viewer.
--
-- Every channel dispatcher (email, SMS, WhatsApp, etc.) moves permanently-
-- failed messages into a DLQ row here rather than discarding them silently.
-- Operators can browse the queue, inspect failure reasons, retry individual
-- messages (which re-enqueues them with a fresh dispatch attempt), or
-- discard them (writes an audit event + marks the row so it's excluded from
-- counts but kept for 30-day forensics).
--
-- We store a *normalised* DLQ row regardless of the underlying broker
-- (RabbitMQ DLX, Kafka topic, in-process retry exhaustion) so the UI
-- presents a single surface. Each channel's dispatcher writes here instead
-- of the broker-native DLQ.

CREATE TABLE IF NOT EXISTS dlq_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The channel that failed.
    channel         TEXT NOT NULL,
    -- Originating message id from the messages table.
    message_id      UUID,
    -- Idempotency key from the original send request.
    idempotency_key TEXT,
    -- Why it ended up in the DLQ.
    failure_reason  TEXT NOT NULL,
    -- The full dispatch attempt log (JSON array of {ts, attempt, error}).
    attempt_log     JSONB NOT NULL DEFAULT '[]',
    -- How many times we retried before giving up.
    attempts        INTEGER NOT NULL DEFAULT 1,
    -- Provider-level error code if the downstream returned one.
    provider_error_code TEXT,
    provider_error_msg  TEXT,
    -- Original dispatch payload for re-queue.
    payload_json    JSONB NOT NULL,
    -- 'PENDING' | 'RETRYING' | 'RETRIED_OK' | 'DISCARDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','RETRYING','RETRIED_OK','DISCARDED')),
    retried_at      TIMESTAMPTZ,
    retried_by      UUID,
    discarded_at    TIMESTAMPTZ,
    discarded_by    UUID,
    discard_reason  TEXT,
    enqueued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS dlq_messages_tenant_pending_idx
    ON dlq_messages (tenant_id, status, enqueued_at DESC);
CREATE INDEX IF NOT EXISTS dlq_messages_channel_idx
    ON dlq_messages (tenant_id, channel, status);
CREATE INDEX IF NOT EXISTS dlq_messages_message_id_idx
    ON dlq_messages (message_id) WHERE message_id IS NOT NULL;
-- Sweep index for 30-day retention.
CREATE INDEX IF NOT EXISTS dlq_messages_sweep_idx
    ON dlq_messages (enqueued_at);
-- Delivery Receipt (DLR) reconciliation.
--
-- For every outbound SMS/WhatsApp/email/voice send, the provider eventually
-- delivers a status update — delivered, failed, expired. In an ideal world
-- every DLR arrives on the inbound webhook within seconds. In practice
-- providers drop them, fall behind, or send malformed ones; we end up with
-- messages stuck in DISPATCHING/SENT forever and silently incorrect
-- deliverability metrics.
--
-- This table records per-message expectations + actuals: when we expect
-- a final DLR by, what state we eventually land on, and (when nothing
-- arrives) the reconciliation worker's polled fallback result. The
-- worker chases provider GET-status endpoints for any expectation older
-- than a configurable timeout.

CREATE TABLE IF NOT EXISTS dlr_expectations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID NOT NULL,
    channel         TEXT NOT NULL,                       -- 'SMS','EMAIL','WHATSAPP','VOICE'
    provider        TEXT NOT NULL,                       -- 'TWILIO','SENDGRID','MESSAGEBIRD',...
    -- Provider-side message id we need to GET status for.
    provider_message_id TEXT NOT NULL,
    -- When we expect a final-state DLR by. Computed from channel-specific
    -- norms (SMS: 60 min, email: 24h, voice: 30 min, WhatsApp: 60 min).
    expected_by     TIMESTAMPTZ NOT NULL,
    -- 'WAITING' (no DLR yet) | 'RECONCILED' (DLR arrived or poll resolved)
    -- | 'GAVE_UP' (timeout reached, marked as UNKNOWN).
    state           TEXT NOT NULL DEFAULT 'WAITING'
        CHECK (state IN ('WAITING','RECONCILED','GAVE_UP')),
    -- Final status once known. Mirrors message-status enum.
    final_status    TEXT,
    -- How we resolved it: 'WEBHOOK' (DLR arrived as expected), 'POLLED'
    -- (worker called provider GET), 'TIMEOUT' (we gave up).
    resolution_mode TEXT,
    -- Track poll attempts so we don't hammer providers — exponential
    -- backoff between attempts.
    poll_attempts   INTEGER NOT NULL DEFAULT 0,
    last_polled_at  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    reconciled_at   TIMESTAMPTZ,
    UNIQUE (provider, provider_message_id)
);

-- Worker scan: oldest unreconciled rows past their expected_by, with
-- backoff between polls.
CREATE INDEX IF NOT EXISTS dlr_expectations_due_idx
    ON dlr_expectations (expected_by)
    WHERE state = 'WAITING';
CREATE INDEX IF NOT EXISTS dlr_expectations_tenant_idx
    ON dlr_expectations (tenant_id, created_at DESC);
-- DNC (Do Not Call) registry sync — Federal DNC + state DNCs + tenant
-- per-list DNCs. Voice + SMS dispatchers check this on every outbound
-- send to avoid TCPA penalties (US ~$500–1500/violation).
--
-- The Federal DNC list has ~250M numbers; we don't store the whole list
-- inline — instead we sync against the FTC's data-download endpoint and
-- store hashed entries (SHA-256 of E.164) for O(1) lookup. Hashing also
-- side-steps having to declare PII residency for the list itself; we
-- treat the hash table as opaque salts.
--
-- State DNCs (Texas, Pennsylvania, Florida, etc.) are smaller and we
-- store full numbers; per-state ops can opt in.
--
-- Tenant-specific suppression already lives in the existing `suppressions`
-- module. The DNC tables here are the *external registry* — orthogonal to
-- the tenant's own opt-out list.

CREATE TABLE IF NOT EXISTS dnc_registries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Identifier ('us_federal','us_state_tx','us_state_ca','wireless_only').
    code            TEXT NOT NULL UNIQUE,
    display_name    TEXT NOT NULL,
    -- 'FEDERAL' | 'STATE' | 'WIRELESS' | 'INDUSTRY' (per-industry e.g. healthcare)
    kind            TEXT NOT NULL CHECK (kind IN ('FEDERAL','STATE','WIRELESS','INDUSTRY')),
    -- Country code (US, CA, UK, AU...).
    country         TEXT NOT NULL,
    region          TEXT,                       -- state/province if applicable
    -- 'ACTIVE' | 'DISABLED' (turned off platform-wide, kept for history)
    status          TEXT NOT NULL DEFAULT 'ACTIVE',
    -- How we ingest. 'API_PULL' (FTC), 'CSV_IMPORT' (state DNCs),
    -- 'STREAMING' (a few states stream deltas via SFTP), 'MANUAL'.
    sync_mode       TEXT NOT NULL DEFAULT 'API_PULL',
    -- URL or other endpoint identifier used by the sync worker.
    sync_endpoint   TEXT,
    -- Default action: 'BLOCK' (refuse send), 'WARN' (flag in audit only).
    default_action  TEXT NOT NULL DEFAULT 'BLOCK'
        CHECK (default_action IN ('BLOCK','WARN')),
    -- Encrypted credentials for paid registry access (FTC charges by area
    -- code; tenants license access). Envelope-encrypted with platform key.
    auth_credentials_enc TEXT,
    last_sync_at    TIMESTAMPTZ,
    last_sync_count INTEGER,
    last_sync_error TEXT,
    -- Schedule: ISO-8601 duration. 'P1D' = daily, 'P1W' = weekly.
    sync_interval   TEXT NOT NULL DEFAULT 'P1D',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Federal DNC entries (and large state lists) stored as hashes for
-- privacy + storage efficiency. Lookups: hash the candidate number and
-- check existence.
CREATE TABLE IF NOT EXISTS dnc_entries_hashed (
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- SHA-256(E.164) → first 8 hex digits + full 32-byte hash. Prefix
    -- partitions reduce hot rows; index seeks find the full hash.
    hash_prefix     TEXT NOT NULL,
    hash_full       BYTEA NOT NULL,
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (registry_id, hash_full)
);
CREATE INDEX IF NOT EXISTS dnc_entries_hashed_prefix_idx
    ON dnc_entries_hashed (hash_prefix);

-- Smaller state DNCs (and the wireless-block list) stored as plaintext
-- E.164 because they're tens of thousands of rows, not millions.
CREATE TABLE IF NOT EXISTS dnc_entries (
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    phone_number    TEXT NOT NULL,             -- E.164
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Some registries publish per-entry metadata (industry exemptions etc.).
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (registry_id, phone_number)
);
CREATE INDEX IF NOT EXISTS dnc_entries_number_idx
    ON dnc_entries (phone_number);

-- Per-tenant DNC overrides: tenant can opt out of consulting a specific
-- registry (rare — usually mandated by law) or opt INTO industry-specific
-- ones (e.g. healthcare org consents to the wireless-only block).
CREATE TABLE IF NOT EXISTS dnc_tenant_subscriptions (
    tenant_id       UUID NOT NULL,
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- 'BLOCK' | 'WARN' | 'IGNORE' (override the registry default).
    action          TEXT NOT NULL DEFAULT 'BLOCK'
        CHECK (action IN ('BLOCK','WARN','IGNORE')),
    -- Justification (compliance audit reads this).
    reason          TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, registry_id)
);

-- Audit trail of DNC checks performed: every "blocked because on DNC"
-- decision writes here so we can prove compliance in a TCPA suit.
CREATE TABLE IF NOT EXISTS dnc_block_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- We DO NOT store the phone number here — we'd be re-PII-ing the DNC
    -- list. Store only the hash prefix so we can correlate without
    -- accumulating a copy of the DNC list per check.
    hash_prefix     TEXT NOT NULL,
    channel         TEXT NOT NULL,
    action          TEXT NOT NULL,             -- 'BLOCK' | 'WARN'
    blocked_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dnc_block_events_tenant_idx
    ON dnc_block_events (tenant_id, blocked_at DESC);
CREATE INDEX IF NOT EXISTS dnc_block_events_sweep_idx
    ON dnc_block_events (blocked_at);
-- Data subject rights (DSR) request log.
--
-- Every export / delete / rectify request a tenant fields gets a row
-- here. The row tracks status (PENDING → IN_PROGRESS → COMPLETED |
-- REJECTED) and the URL the operator can hand back to the requester for
-- the export bundle. Auditors love this table; it's the proof we ran
-- the request inside the regulatory deadline (30 days under GDPR).
--
-- We deliberately keep DSR rows even after fulfilment for the audit
-- window. The PII the row references is purged from the underlying
-- tables; the DSR row itself only references identifiers + timestamps.

CREATE TABLE IF NOT EXISTS dsr_requests (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('EXPORT','DELETE','RECTIFY','RESTRICT','OBJECT')),
    subject_id      TEXT NOT NULL,                       -- email / phone / external id
    subject_kind    TEXT NOT NULL CHECK (subject_kind IN ('EMAIL','PHONE','EXTERNAL_ID')),
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','COMPLETED','REJECTED')),
    requested_by    UUID,                                -- the operator that filed the request
    rejection_reason TEXT,
    bundle_url      TEXT,                                -- export bundle (S3 signed url) when status = COMPLETED
    summary_json    JSONB,                               -- counts of rows touched per table
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS dsr_requests_tenant_status_idx
    ON dsr_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS dsr_requests_subject_idx
    ON dsr_requests (tenant_id, subject_id);
-- Dunning state — one row per failed-charge → recovery pipeline.
--
-- The cron worker in services/scheduler reads ``next_attempt_at <= now()``,
-- attempts the provider charge, then calls ``DunningService.advance``
-- to move the stage forward (or mark recovered).

CREATE TABLE dunning_state (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID         NOT NULL,
  invoice_id        VARCHAR(120) NOT NULL,
  provider          VARCHAR(20)  NOT NULL,         -- stripe | razorpay
  amount_micros     BIGINT       NOT NULL,
  currency          VARCHAR(8)   NOT NULL,
  reason            TEXT,
  stage             VARCHAR(20)  NOT NULL DEFAULT 'pending'
                                 CHECK (stage IN
                                   ('pending','soft','firm','final','suspended','recovered')),
  attempt           INT          NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ  NOT NULL,
  last_attempt_at   TIMESTAMPTZ,
  recovered_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, invoice_id)
);

CREATE INDEX ix_dunning_due
  ON dunning_state (next_attempt_at)
  WHERE stage NOT IN ('recovered','suspended');

CREATE INDEX ix_dunning_tenant
  ON dunning_state (tenant_id, stage);
-- Email bounce events + suppression list + per-domain rate buckets.
-- bounce-handler.service.ts inserts into all three tables.

CREATE TABLE email_bounce_events (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  message_id        UUID,
  provider          VARCHAR(60)   NOT NULL,
  provider_event_id VARCHAR(255),
  event_type        VARCHAR(60)   NOT NULL,
  bounce_type       VARCHAR(60),
  bounce_subtype    VARCHAR(60),
  recipient         VARCHAR(320)  NOT NULL,
  diagnostic_code   VARCHAR(512),
  feedback_type     VARCHAR(60),
  raw_payload       JSONB,
  processed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON email_bounce_events (tenant_id, created_at DESC);
CREATE INDEX ON email_bounce_events (project_id, created_at DESC);
CREATE INDEX ON email_bounce_events (tenant_id, recipient);
CREATE INDEX ON email_bounce_events (provider_event_id) WHERE provider_event_id IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE email_suppression_entries (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  email         VARCHAR(320) NOT NULL,
  reason        VARCHAR(60)  NOT NULL,
  source_event_id UUID,
  expires_at    TIMESTAMPTZ,
  removed_at    TIMESTAMPTZ,
  removed_reason VARCHAR(120),
  added_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email)
  -- partial unique enforced in service: WHERE removed_at IS NULL
);

CREATE INDEX ON email_suppression_entries (tenant_id, email);
CREATE INDEX ON email_suppression_entries (tenant_id, added_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE email_bounce_rate_buckets (
  domain        VARCHAR(255)  NOT NULL,
  tenant_id     UUID          NOT NULL,
  bucket_start  TIMESTAMPTZ   NOT NULL,
  sends         BIGINT        NOT NULL DEFAULT 0,
  bounces       BIGINT        NOT NULL DEFAULT 0,
  complaints    BIGINT        NOT NULL DEFAULT 0,
  PRIMARY KEY   (domain, tenant_id, bucket_start)
);

CREATE INDEX ON email_bounce_rate_buckets (tenant_id, bucket_start DESC);

-- Sender domains (one domain can have multiple DNS records)
CREATE TABLE IF NOT EXISTS email_sender_domains (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  domain          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  spf_expected    TEXT,
  dmarc_expected  TEXT,
  spf_status      TEXT NOT NULL DEFAULT 'PENDING',
  dkim_status     TEXT NOT NULL DEFAULT 'PENDING',
  dmarc_status    TEXT NOT NULL DEFAULT 'PENDING',
  spf_observed    TEXT,
  dmarc_observed  TEXT,
  last_checked_at TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT esd_status_ck CHECK (status IN ('PENDING','VERIFIED','FAILED','REVOKED')),
  UNIQUE (project_id, domain)
);
CREATE INDEX IF NOT EXISTS email_sender_domains_project_idx ON email_sender_domains(project_id);

-- DNS records to provision per domain (DKIM selectors, SPF, DMARC)
CREATE TABLE IF NOT EXISTS email_dns_records (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id     UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  record_type   TEXT NOT NULL,             -- DKIM | SPF | DMARC | MX | CNAME
  host          TEXT NOT NULL,             -- e.g. "default._domainkey"
  value         TEXT NOT NULL,             -- expected TXT/CNAME value
  priority      INTEGER,                   -- MX priority
  ttl_seconds   INTEGER NOT NULL DEFAULT 3600,
  is_verified   BOOLEAN NOT NULL DEFAULT false,
  verified_at   TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  failure_reason TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT edr_type_ck CHECK (record_type IN ('DKIM','SPF','DMARC','MX','CNAME','TXT'))
);
CREATE INDEX IF NOT EXISTS email_dns_records_domain_idx ON email_dns_records(domain_id);

-- DKIM key pairs (generated per domain, rotatable)
CREATE TABLE IF NOT EXISTS email_dkim_keys (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  selector        TEXT NOT NULL,
  public_key      TEXT NOT NULL,
  private_key_enc BYTEA NOT NULL,           -- encrypted private key
  bit_length      INTEGER NOT NULL DEFAULT 2048,
  algorithm       TEXT NOT NULL DEFAULT 'rsa',
  status          TEXT NOT NULL DEFAULT 'PENDING',
  activated_at    TIMESTAMPTZ,
  rotated_at      TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  retired_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT dkim_status_ck CHECK (status IN ('PENDING','ACTIVE','ROTATING','REVOKED','RETIRED')),
  UNIQUE (domain_id, selector)
);
CREATE INDEX IF NOT EXISTS email_dkim_keys_domain_idx ON email_dkim_keys(domain_id);

-- Verification check log
CREATE TABLE IF NOT EXISTS email_domain_check_log (
  id          UUID DEFAULT gen_random_uuid(),
  domain_id   UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  record_id   UUID NOT NULL REFERENCES email_dns_records(id) ON DELETE CASCADE,
  passed      BOOLEAN NOT NULL,
  actual_value TEXT,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, checked_at)
) PARTITION BY RANGE (checked_at);
CREATE TABLE IF NOT EXISTS email_domain_check_log_default PARTITION OF email_domain_check_log DEFAULT;
CREATE INDEX IF NOT EXISTS email_domain_check_log_domain_idx
  ON email_domain_check_log(domain_id, checked_at);
-- Append-only log of every DNS poll result for email sender domains.
-- One row per (domain × DNS record type × poll run).

CREATE TABLE IF NOT EXISTS email_domain_check_log (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id     UUID         NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
  record_id     UUID         NOT NULL REFERENCES email_dns_records(id) ON DELETE CASCADE,
  passed        BOOLEAN      NOT NULL,
  -- What we actually observed in DNS at check time (may be NULL if lookup failed)
  actual_value  TEXT,
  -- The value we expected to see
  expected_value TEXT,
  error_message TEXT,
  checked_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  tenant_id     UUID,                 -- denorm for partitioning
  project_id    UUID
);

CREATE INDEX IF NOT EXISTS email_dcl_domain_idx
  ON email_domain_check_log (domain_id, checked_at DESC);
CREATE INDEX IF NOT EXISTS email_dcl_failed_idx
  ON email_domain_check_log (domain_id, record_id, checked_at DESC)
  WHERE passed = FALSE;
-- Email click heatmap.
--
-- email-tracking already records every open/click event. The heatmap
-- surface is the *aggregation* of those into a per-template, per-link
-- count + position rollup so the dashboard can render "this link was
-- clicked 42% of the time, and it's in the third paragraph".
--
-- We track three rollup grains:
--   • per (template_id, link_url)            — universal "where do
--                                              recipients click in this
--                                              template?"
--   • per (template_id, link_url, day)       — trend over time
--   • per (template_id, dom_zone)            — "header / hero / body /
--                                              footer" so marketers can
--                                              spot dead zones
--
-- Updated incrementally by a worker that drains email-tracking events;
-- idempotent via per-event id tracking so re-running is safe.

CREATE TABLE IF NOT EXISTS email_heatmap_link_totals (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    link_url        TEXT NOT NULL,
    -- 'header','hero','body','cta','footer','unknown' — assigned by the
    -- template editor when the link is authored.
    dom_zone        TEXT NOT NULL DEFAULT 'unknown',
    -- Total opens of any email rendering this template; we need the
    -- denominator separately because not every recipient is a clicker.
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    -- Distinct recipients who clicked. Helps separate "100 clicks from
    -- 100 people" from "100 clicks from 5 bots".
    unique_clickers BIGINT NOT NULL DEFAULT 0,
    first_click_at  TIMESTAMPTZ,
    last_click_at   TIMESTAMPTZ,
    UNIQUE (template_id, link_url)
);

CREATE INDEX IF NOT EXISTS email_heatmap_link_totals_template_idx
    ON email_heatmap_link_totals (template_id, clicks DESC);

CREATE TABLE IF NOT EXISTS email_heatmap_daily (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    link_url        TEXT NOT NULL,
    day             DATE NOT NULL,
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (template_id, link_url, day)
);

CREATE INDEX IF NOT EXISTS email_heatmap_daily_template_idx
    ON email_heatmap_daily (template_id, day DESC);

-- Idempotency cursor so the rollup worker doesn't double-count.
-- Tracks the last email-tracking event id we've processed per template.
CREATE TABLE IF NOT EXISTS email_heatmap_cursor (
    template_id     UUID PRIMARY KEY,
    last_event_id   UUID,
    last_event_at   TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Email reputation + DNSBL (DNS blocklist) monitor.
--
-- An IP that lands on Spamhaus SBL, CBL, XBL, or PSBL bleeds delivery
-- everywhere within hours. Same goes for SORBS, Barracuda, SpamCop. We
-- can't afford to find this out from customer complaints — we have to
-- detect it ourselves and re-route around the blocked IP fast.
--
-- The reputation check worker walks every ACTIVE sending IP every
-- ~15 min, queries each configured DNSBL via the standard reversed-IP
-- TXT lookup, and records hits. Multiple consecutive hits on the same
-- (ip, dnsbl) tuple promote the IP's overall status to BLACKLISTED,
-- which removes it from the SMS/email LCR engine until cleared.
--
-- We track *historical* hits so the operator can answer "this IP got
-- listed Tuesday at 3am — what changed that day?" Bounce-rate
-- aggregations from email_dmarc_reports + dispatcher counters feed the
-- bigger-picture `email_ip_reputation_snapshots` rolled forward daily.

CREATE TABLE IF NOT EXISTS email_sending_ips (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- IPv4 or IPv6 address used for outbound SMTP.
    ip_address      TEXT NOT NULL UNIQUE,
    -- Pool name — 'shared', 'dedicated-<tenant>', 'warmup', etc.
    pool            TEXT NOT NULL DEFAULT 'shared',
    tenant_id       UUID,                       -- null for shared pool
    region          TEXT NOT NULL,
    -- 'ACTIVE' | 'WARMUP' | 'BLACKLISTED' | 'RETIRED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','WARMUP','BLACKLISTED','RETIRED','SUSPENDED')),
    -- 0–100 composite reputation score (computed daily).
    reputation_score INTEGER,
    last_scored_at  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_sending_ips_status_idx
    ON email_sending_ips (status, pool);

-- DNSBL providers we check. Operator-managed catalog.
CREATE TABLE IF NOT EXISTS email_dnsbl_providers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL UNIQUE,        -- 'spamhaus-sbl','sorbs-spam', etc.
    zone            TEXT NOT NULL,               -- e.g. 'sbl.spamhaus.org'
    -- Severity: 'CRITICAL' (auto-blacklist), 'WARNING' (alert only).
    severity        TEXT NOT NULL DEFAULT 'CRITICAL'
        CHECK (severity IN ('CRITICAL','WARNING')),
    -- Some DNSBLs report only fresh listings via TXT records; others
    -- via A records. The worker matches based on this.
    response_kind   TEXT NOT NULL DEFAULT 'A'    -- 'A'|'TXT'|'AAAA'
        CHECK (response_kind IN ('A','TXT','AAAA')),
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-IP × per-DNSBL listing rows. UPSERT'd by the check worker. A new
-- listing inserts; clearing on a subsequent check sets cleared_at.
CREATE TABLE IF NOT EXISTS email_dnsbl_listings (
    ip_id           UUID NOT NULL REFERENCES email_sending_ips(id) ON DELETE CASCADE,
    provider_id     UUID NOT NULL REFERENCES email_dnsbl_providers(id) ON DELETE CASCADE,
    -- 'LISTED' | 'CLEARED' — current state.
    state           TEXT NOT NULL CHECK (state IN ('LISTED','CLEARED')),
    -- Response data from the DNS query for forensics.
    response_text   TEXT,
    first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ,
    PRIMARY KEY (ip_id, provider_id)
);
CREATE INDEX IF NOT EXISTS email_dnsbl_listings_listed_idx
    ON email_dnsbl_listings (provider_id, state, last_seen_at DESC)
    WHERE state = 'LISTED';

-- Daily reputation rollup so the dashboard can chart score-over-time
-- without recomputing.
CREATE TABLE IF NOT EXISTS email_ip_reputation_snapshots (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ip_id           UUID NOT NULL REFERENCES email_sending_ips(id) ON DELETE CASCADE,
    snapshot_date   DATE NOT NULL,
    reputation_score INTEGER NOT NULL,
    bounce_rate     NUMERIC(5,4),                -- 0.0123 = 1.23%
    spam_rate       NUMERIC(5,4),
    dnsbl_hits      INTEGER NOT NULL DEFAULT 0,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (ip_id, snapshot_date)
);
CREATE INDEX IF NOT EXISTS email_ip_reputation_snapshots_ip_idx
    ON email_ip_reputation_snapshots (ip_id, snapshot_date DESC);
-- Email sender authentication: domain ownership + DKIM/SPF/DMARC.
--
-- Email deliverability hangs on three DNS records:
--
--   SPF    — TXT on @ that authorizes our sending IPs.
--   DKIM   — TXT on selectors._domainkey that publishes our public signing
--            key. We sign every outgoing message with the matching private
--            key; receivers verify against the published pubkey.
--   DMARC  — TXT on _dmarc that tells receivers what to do with mail that
--            fails SPF/DKIM (none/quarantine/reject) and where to send
--            aggregate reports.
--
-- Lifecycle:
--   1. Tenant adds a sending domain → row inserted (status PENDING).
--   2. We generate a DKIM keypair, derive expected SPF + DMARC values,
--      and surface a "Add these DNS records" panel to the user.
--   3. A poller dig's for the records every ~15 minutes. When all three
--      match, status flips to VERIFIED.
--   4. Daily DMARC aggregate reports (RUA) land in our inbox, get parsed,
--      and append-only rows go into dmarc_reports. Customers see "94% of
--      mail authenticated last week" in the dashboard.
--
-- Why store the private key encrypted in-row: rotation. Customers rotate
-- DKIM keys every 6 months for crypto hygiene; we need both the OLD key
-- (to keep signing during the cutover window) and the NEW key. Keys are
-- envelope-encrypted with the tenant DEK before storage.

CREATE TABLE IF NOT EXISTS email_sender_domains (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    domain          TEXT NOT NULL,
    -- 'PENDING' | 'PARTIAL' | 'VERIFIED' | 'FAILED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','PARTIAL','VERIFIED','FAILED','SUSPENDED')),
    -- Per-record verification state. Each is 'pending'|'ok'|'mismatch'.
    spf_status      TEXT NOT NULL DEFAULT 'pending',
    dkim_status     TEXT NOT NULL DEFAULT 'pending',
    dmarc_status    TEXT NOT NULL DEFAULT 'pending',
    -- The values we expect to see in DNS.
    spf_expected    TEXT,
    dmarc_expected  TEXT,
    -- Most recent observed DNS contents (for the UI "we see X" panel).
    spf_observed    TEXT,
    dmarc_observed  TEXT,
    last_polled_at  TIMESTAMPTZ,
    verified_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, domain)
);
CREATE INDEX IF NOT EXISTS email_sender_domains_poll_idx
    ON email_sender_domains (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','PARTIAL','VERIFIED');

-- DKIM keypairs: one row per selector. Keep old keys (status='RETIRED')
-- around for 60 days so trailing in-flight mail still verifies.
CREATE TABLE IF NOT EXISTS email_dkim_keys (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
    selector        TEXT NOT NULL,           -- e.g. 'com0-1' (rotates per generation)
    public_key      TEXT NOT NULL,           -- base64 RSA public key (no header/footer)
    -- Envelope-encrypted private key (AES-GCM with tenant DEK).
    private_key_enc TEXT NOT NULL,
    bit_length      INTEGER NOT NULL DEFAULT 2048
        CHECK (bit_length IN (1024, 2048)),
    -- 'ACTIVE' (currently signing) | 'PENDING' (rotated in, not signing yet)
    --   | 'RETIRED' (still valid for trailing verification, ≤60d old)
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','ACTIVE','RETIRED')),
    activated_at    TIMESTAMPTZ,
    retired_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain_id, selector)
);
CREATE INDEX IF NOT EXISTS email_dkim_keys_domain_idx
    ON email_dkim_keys (domain_id, status);

-- DMARC aggregate reports parsed from RUA mailbox.
CREATE TABLE IF NOT EXISTS email_dmarc_reports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
    reporting_org   TEXT NOT NULL,           -- e.g. 'google.com','outlook.com'
    report_id       TEXT NOT NULL,           -- the report's own id (used for dedup)
    range_begin     TIMESTAMPTZ NOT NULL,
    range_end       TIMESTAMPTZ NOT NULL,
    -- Per-source-IP aggregate counts: JSON array of { ip, count, spfPass,
    -- dkimPass, dmarcPass, disposition }.
    records         JSONB NOT NULL DEFAULT '[]',
    total_messages  INTEGER NOT NULL DEFAULT 0,
    pass_count      INTEGER NOT NULL DEFAULT 0,
    fail_count      INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain_id, reporting_org, report_id)
);
CREATE INDEX IF NOT EXISTS email_dmarc_reports_domain_idx
    ON email_dmarc_reports (domain_id, range_end DESC);
-- Email-level tracking events (open, click, unsubscribe) decoded from
-- pixel/redirect webhooks. These are the raw events; the heatmap worker
-- rolls them up into email_heatmap_* aggregates.

CREATE TABLE IF NOT EXISTS email_tracking_events (
  id             UUID         DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL,
  project_id     UUID,
  message_id     UUID,                    -- FK to messages (soft ref for speed)
  template_id    UUID,
  -- 'OPEN' | 'CLICK' | 'UNSUBSCRIBE' | 'SPAM_COMPLAINT' | 'BOUNCE'
  kind           VARCHAR(20)  NOT NULL
                 CHECK (kind IN ('OPEN','CLICK','UNSUBSCRIBE','SPAM_COMPLAINT','BOUNCE')),
  link_url       TEXT,                    -- for CLICK events
  dom_zone       VARCHAR(40),             -- 'header'|'hero'|'body'|'cta'|'footer'|'unknown'
  -- Hashed recipient address — used for unique-open/unique-click counting;
  -- never stores the raw email address here for privacy.
  recipient_hash VARCHAR(64),
  ip_address     INET,
  user_agent     TEXT,
  occurred_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE IF NOT EXISTS email_tracking_events_default
  PARTITION OF email_tracking_events DEFAULT;

CREATE INDEX IF NOT EXISTS ete_message_idx
  ON email_tracking_events (message_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ete_template_idx
  ON email_tracking_events (template_id, kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ete_tenant_idx
  ON email_tracking_events (tenant_id, occurred_at DESC);
-- Recipient engagement scoring.
--
-- For every contact, we maintain a rolling 0..100 engagement score from
-- their interaction history: sends, opens, clicks, replies, opt-outs,
-- bounces. The score drives:
--
--   • Sender-list hygiene: never email contacts with score <10 — they're
--     dead weight that drags down deliverability metrics.
--   • Reactivation campaigns: target the 10..30 bucket with win-back
--     messaging.
--   • Segment exclusions: high-frequency campaigns auto-exclude
--     <30 to protect reputation.
--
-- We recompute incrementally — every event for a contact updates the
-- score via the worker. Last-touch timestamp drives decay: long-idle
-- contacts drift toward 0 over time so the score stays current.

CREATE TABLE IF NOT EXISTS contact_engagement_scores (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    score           SMALLINT NOT NULL DEFAULT 50
        CHECK (score BETWEEN 0 AND 100),
    bucket          TEXT NOT NULL DEFAULT 'NEUTRAL'
        CHECK (bucket IN ('CHAMPION','ACTIVE','NEUTRAL','DRIFTING','DEAD')),
    -- Per-event lifetime counters (since contact first emerged). Used
    -- to recompute the score on demand or to debug "why is this score
    -- so low?".
    sends           BIGINT NOT NULL DEFAULT 0,
    delivered       BIGINT NOT NULL DEFAULT 0,
    bounces         BIGINT NOT NULL DEFAULT 0,
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    replies         BIGINT NOT NULL DEFAULT 0,
    opt_outs        BIGINT NOT NULL DEFAULT 0,
    spam_reports    BIGINT NOT NULL DEFAULT 0,
    -- Decay anchor.
    last_engagement_at TIMESTAMPTZ,
    last_send_at    TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, contact_id)
);

CREATE INDEX IF NOT EXISTS contact_engagement_bucket_idx
    ON contact_engagement_scores (tenant_id, bucket);
CREATE INDEX IF NOT EXISTS contact_engagement_score_idx
    ON contact_engagement_scores (tenant_id, score);
-- Tenant feature flags.
--
-- Production needs a fast way to gate features:
--   • Risk-managed launches: roll WhatsApp Flows out to 5% of tenants
--     this week, watch error rates, ramp to 50%, then 100%.
--   • Enterprise overrides: this Business-tier tenant signed a contract
--     that includes the "beta" voice agent — flip them on individually
--     without touching anyone else.
--   • Kill switches: a regional carrier outage means we disable SMS in
--     a region globally until they're back.
--
-- Two tables:
--   feature_flags        — definition + default rollout (percentage).
--   feature_flag_overrides — per-tenant explicit on/off (wins over %).
--
-- Resolution at read time: if an override exists, use it. Otherwise,
-- bucket the tenant id deterministically into [0, 100) and compare to
-- the flag's rollout_percentage. Bucketing is deterministic so a tenant
-- doesn't flip in and out as rollout creeps up.

CREATE TABLE IF NOT EXISTS feature_flags (
    key             TEXT PRIMARY KEY,
    description     TEXT NOT NULL,
    -- 'BOOLEAN' (on/off) | 'STRING' (e.g. provider routing variant) |
    -- 'JSON' (configuration blob).
    flag_kind       TEXT NOT NULL DEFAULT 'BOOLEAN'
        CHECK (flag_kind IN ('BOOLEAN','STRING','JSON')),
    -- Default value when nothing else matches. For BOOLEAN this is
    -- 'true'/'false'; for STRING it's the string; for JSON, the JSON.
    default_value   TEXT NOT NULL DEFAULT 'false',
    -- Percentage rollout 0..100. Bucketing is by tenant id. Ignored for
    -- non-BOOLEAN flags (those are explicit-only).
    rollout_percentage SMALLINT NOT NULL DEFAULT 0
        CHECK (rollout_percentage BETWEEN 0 AND 100),
    -- Optional safety: refuse a percentage rollout once an incident
    -- has been recorded against this flag. Cleared by hand.
    rollout_locked  BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'ACTIVE','DEPRECATED','RETIRED' — retired flags fall back to
    -- default and the dashboard surfaces a "clean me up" prompt.
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','DEPRECATED','RETIRED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feature_flag_overrides (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    flag_key        TEXT NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Effective value when this override applies.
    value           TEXT NOT NULL,
    reason          TEXT,
    -- When the override should expire — e.g., "beta access until Q4".
    expires_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (flag_key, tenant_id)
);

CREATE INDEX IF NOT EXISTS feature_flag_overrides_tenant_idx
    ON feature_flag_overrides (tenant_id);
CREATE INDEX IF NOT EXISTS feature_flag_overrides_expiry_idx
    ON feature_flag_overrides (expires_at) WHERE expires_at IS NOT NULL;
-- Auto-generated seed file for fx_rates

CREATE TABLE IF NOT EXISTS fx_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_currency VARCHAR(10) NOT NULL,
  rate NUMERIC(15, 6) NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Geo-fenced send enforcement.
--
-- Compliance + sanctions + carrier policy all require us to refuse
-- certain combinations of (sender country, recipient country, channel):
--
--   • US sanctions: never send to Cuba, Iran, North Korea, Syria, Crimea/
--     Sevastopol regardless of channel.
--   • Carrier policy: A2P SMS into Vietnam requires pre-registration.
--   • Tenant policy: an EU-only tenant wants a hard "never send outside
--     EU" guard so a misconfigured workflow can't cross the border.
--
-- Two rule types:
--   GLOBAL — enforced for all tenants regardless of opt-out (sanctions).
--   TENANT — tenant-specific allowlist / denylist.
--
-- The send pipeline calls `evaluate(...)` before dispatch; a BLOCKED
-- verdict drops the message into the DLQ with `geo-fence` as the reason.

CREATE TABLE IF NOT EXISTS geo_fences (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL tenant_id = global rule. Operators (com0 staff) own these.
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    scope           TEXT NOT NULL CHECK (scope IN ('GLOBAL','TENANT')),
    -- 'BLOCK' (refuse) | 'ALLOWLIST_ONLY' (refuse anything NOT in `allowed_*`).
    rule_kind       TEXT NOT NULL CHECK (rule_kind IN ('BLOCK','ALLOWLIST_ONLY')),
    -- Channels the rule applies to. '*' means all.
    channels        TEXT[] NOT NULL DEFAULT ARRAY['*']::TEXT[],
    -- For BLOCK rules: countries to refuse. For ALLOWLIST_ONLY: the
    -- only countries allowed.
    countries       TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Optional region restriction inside a country (e.g. 'CRIMEA').
    -- Free-form text; the resolver maps recipient → region via a
    -- prefix table maintained by the lookup module.
    regions         TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Whether the sender country also applies. NULL = recipient-only.
    sender_countries TEXT[],
    -- Human-readable reason that shows up in the DLQ row + audit log.
    reason          TEXT NOT NULL,
    -- 'SANCTIONS','CARRIER_POLICY','TENANT_POLICY','DPA','OTHER'.
    category        TEXT NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Optional override TTL: a sales-engineering exception that
    -- expires automatically. After expiry the rule re-enables itself.
    override_until  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS geo_fences_lookup_idx
    ON geo_fences (scope, enabled);
CREATE INDEX IF NOT EXISTS geo_fences_tenant_idx
    ON geo_fences (tenant_id, enabled) WHERE tenant_id IS NOT NULL;

-- Decisions ledger — every BLOCK is logged for compliance evidence.
-- A nightly sweep purges rows past the tenant's retention window.
CREATE TABLE IF NOT EXISTS geo_fence_decisions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID,
    fence_id        UUID REFERENCES geo_fences(id) ON DELETE SET NULL,
    sender_country  TEXT,
    recipient_country TEXT,
    recipient_region TEXT,
    channel         TEXT NOT NULL,
    decision        TEXT NOT NULL CHECK (decision IN ('ALLOW','BLOCK','ALLOWLIST_REJECT')),
    reason          TEXT,
    decided_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS geo_fence_decisions_tenant_idx
    ON geo_fence_decisions (tenant_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS geo_fence_decisions_message_idx
    ON geo_fence_decisions (message_id) WHERE message_id IS NOT NULL;
-- Project holiday calendar.
--
-- Multiple subsystems need "is today a holiday for this project?":
--   • out-of-office (fires the holiday template instead of OOO)
--   • quiet-hours (extends to entire day)
--   • SLA module (excludes holidays from response-time SLOs)
--   • scheduled-reports (skips Monday digest if Monday is a holiday)
--
-- We centralize the calendar so all of them read from one place
-- instead of each maintaining their own list. Entries are project-
-- scoped because two projects in the same tenant may serve different
-- regional customer bases ("Acme US" follows US holidays, "Acme EU"
-- follows UK).
--
-- We pre-seed a global catalog of common public holidays per country
-- (`country_code`) that projects can opt into via `project_holiday_subscriptions`
-- rather than entering 50 rows manually.

CREATE TABLE IF NOT EXISTS holiday_calendar_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,                   -- 'Christmas Day'
    observed_on     DATE NOT NULL,                   -- '2026-12-25'
    -- 'PUBLIC' (legally observed) | 'COMPANY' (we close on this day even
    -- though the country doesn't) | 'OBSERVED' (legal but shifted, e.g.
    -- when Christmas falls on a weekend).
    kind            TEXT NOT NULL DEFAULT 'PUBLIC'
        CHECK (kind IN ('PUBLIC','COMPANY','OBSERVED')),
    -- Tag that originated this row: 'CUSTOM' for hand-added, country
    -- code for ones imported from a country subscription.
    source          TEXT NOT NULL DEFAULT 'CUSTOM',
    -- Some teams want partial-day coverage (e.g. "half-day on Christmas
    -- Eve"). When set, OOO + SLA modules honor it.
    half_day        BOOLEAN NOT NULL DEFAULT FALSE,
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (project_id, observed_on, name)
);

CREATE INDEX IF NOT EXISTS holiday_calendar_lookup_idx
    ON holiday_calendar_entries (project_id, observed_on);

-- Country subscriptions: project opts into all PUBLIC holidays of a
-- country, kept in sync by the worker.
CREATE TABLE IF NOT EXISTS project_holiday_subscriptions (
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    country_code    TEXT NOT NULL,
    subscribed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, country_code)
);

-- Global catalog of public holidays per country. Seeded from a static
-- source per year. Worker reads this + project_holiday_subscriptions to
-- materialize rows into holiday_calendar_entries with source = country_code.
CREATE TABLE IF NOT EXISTS public_holiday_catalog (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    country_code    TEXT NOT NULL,
    name            TEXT NOT NULL,
    observed_on     DATE NOT NULL,
    is_observed_shift BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (country_code, observed_on, name)
);

CREATE INDEX IF NOT EXISTS public_holiday_catalog_country_idx
    ON public_holiday_catalog (country_code, observed_on);
-- Unused table
-- Tenant impersonation sessions.
--
-- Super-admin support engineers occasionally need to debug an issue by
-- looking at a tenant's data through the dashboard's normal lens. We
-- gate this carefully:
--
--   • SUPERADMIN role required (the platform's, not the tenant's).
--   • Auto-expires after 60 minutes by default.
--   • Read-only by default; write access is opt-in per session and
--     surfaces an extra warning bar in the dashboard.
--   • Every API request made under an impersonation token is tagged
--     with the row id, so the audit log proves which support engineer
--     did what.
--
-- This table is the system-of-record for "who's currently impersonating
-- whom"; the dashboard renders an alert bar to anyone with admin role
-- in the impersonated tenant ("a Com0 support engineer is currently
-- viewing your account").

CREATE TABLE IF NOT EXISTS impersonation_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The platform-level operator (Com0 employee), not a tenant member.
    operator_id     UUID NOT NULL,
    operator_email  CITEXT NOT NULL,
    -- The tenant the operator is impersonating *into*.
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Justification — required at session creation; visible to the tenant.
    reason          TEXT NOT NULL,
    -- Linked support ticket for trail (Linear / Jira / Zendesk id).
    ticket_ref      TEXT,
    -- Permission scope.
    write_access    BOOLEAN NOT NULL DEFAULT FALSE,
    -- TTL.
    expires_at      TIMESTAMPTZ NOT NULL,
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID,
    -- Throughout the session we count requests so the audit log shows
    -- "operator made N writes against tenant X".
    request_count   BIGINT NOT NULL DEFAULT 0,
    write_count     BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS impersonation_sessions_tenant_active_idx
    ON impersonation_sessions (tenant_id, expires_at)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS impersonation_sessions_operator_idx
    ON impersonation_sessions (operator_id, created_at DESC);
-- Inbound message routing rules.
--
-- When an SMS, WhatsApp message, or voice call arrives, the inbound-receiver
-- service needs to decide what to do with it:
--   • Route to a webhook endpoint (default Twilio-compatible behaviour).
--   • Assign to a conversation thread + human agent inbox.
--   • Trigger an IVR flow (voice) or auto-reply template (SMS/WA).
--   • Hand off to an AI agent.
--   • Block/ignore (e.g. STOP already processed, spam filter).
--
-- Rules are evaluated in priority order. The first matching rule wins.
-- A rule can match on: keyword, regex, sender country, time-of-day window,
-- sender number prefix, channel, or "catch-all" (no conditions = default).
--
-- Rules live per-project and per-channel; the inbound-receiver fetches the
-- compiled rule set from a Redis cache (TTL 30s) refreshed on every rule edit.

CREATE TABLE IF NOT EXISTS inbound_routing_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- 'sms' | 'whatsapp' | 'voice' | 'email' | 'rcs'
    channel         TEXT NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Lower number = higher priority (evaluated ascending).
    priority        INTEGER NOT NULL DEFAULT 100,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Match conditions (all must be true unless match_mode='ANY').
    match_mode      TEXT NOT NULL DEFAULT 'ALL'
        CHECK (match_mode IN ('ALL','ANY')),
    -- Keyword exact match (case-insensitive).
    keyword         TEXT,
    -- Regex match against the message body.
    body_regex      TEXT,
    -- ISO-3166-1 alpha-2 country codes that qualify.
    sender_countries TEXT[],
    -- E.164 prefix (e.g. '+1') to match sender.
    sender_prefix   TEXT,
    -- Time-of-day window in project timezone. 'HH:MM-HH:MM'.
    time_window     TEXT,
    -- Days of week bitmask (1=Mon..7=Sun).
    days_of_week    SMALLINT,
    -- Action to take when matched.
    -- 'WEBHOOK' | 'AGENT_INBOX' | 'IVR_FLOW' | 'AUTO_REPLY' | 'AI_AGENT' | 'BLOCK'
    action          TEXT NOT NULL
        CHECK (action IN
            ('WEBHOOK','AGENT_INBOX','IVR_FLOW','AUTO_REPLY','AI_AGENT','BLOCK')),
    -- Action-specific parameters.
    webhook_id      UUID,
    ivr_flow_id     UUID,
    auto_reply_template_id UUID,
    ai_agent_id     UUID,
    -- Fallback: if the action fails (webhook 5xx, agent overloaded), fall through
    -- to the next matching rule instead of dropping the message.
    fallthrough_on_error BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_routing_rules_project_channel_idx
    ON inbound_routing_rules (project_id, channel, priority ASC)
    WHERE enabled = TRUE;

-- Test harness: record what rule would fire for a given inbound payload.
-- Written by the "dry-run test" endpoint so operators can validate rules
-- before go-live without processing real traffic.
CREATE TABLE IF NOT EXISTS inbound_routing_test_results (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id      UUID NOT NULL,
    -- The payload that was tested.
    test_payload    JSONB NOT NULL,
    -- Which rule matched (null = no match → fell off end of list).
    matched_rule_id UUID REFERENCES inbound_routing_rules(id) ON DELETE SET NULL,
    matched_action  TEXT,
    evaluation_log  JSONB NOT NULL DEFAULT '[]',
    tested_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_routing_test_results_project_idx
    ON inbound_routing_test_results (project_id, tested_at DESC);
-- Inbox snoozing.
--
-- A conversation that's "not actionable until X" should be out of the
-- agent's inbox without being closed. Snoozing pulls the thread off the
-- active queue, schedules a wake event, and (optionally) requeues with
-- a priority bump or auto-assigns to a different queue when it returns.
--
-- Wake reasons: 'TIME' (after N hours), 'CUSTOMER_REPLY' (when they
-- reply), 'EXTERNAL_EVENT' (a webhook fires), 'NEVER' (manual unsnooze).

CREATE TABLE IF NOT EXISTS conversation_snoozes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    snoozed_by      UUID NOT NULL,
    reason          TEXT,
    wake_kind       TEXT NOT NULL CHECK (wake_kind IN ('TIME','CUSTOMER_REPLY','EXTERNAL_EVENT','NEVER')),
    -- For TIME: when to wake. For CUSTOMER_REPLY: NULL (driven by event).
    -- For EXTERNAL_EVENT: NULL (set by external trigger).
    wake_at         TIMESTAMPTZ,
    -- Optional wake-time behavior.
    wake_priority_bump INTEGER NOT NULL DEFAULT 0,        -- adds to queue priority
    wake_assign_to  TEXT,                                  -- 'ORIGINAL','QUEUE','AGENT'
    wake_target_id  UUID,                                  -- agent id or queue id
    -- 'ACTIVE' (currently snoozed) | 'AWOKEN' (woke as planned) |
    -- 'CANCELLED' (manually unsnoozed).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','AWOKEN','CANCELLED')),
    awoken_at       TIMESTAMPTZ,
    awoken_reason   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Single active snooze per conversation. Cancellation flips to
    -- AWOKEN/CANCELLED; new snoozes are then allowed.
    UNIQUE (conversation_id, state) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS conversation_snoozes_active_idx
    ON conversation_snoozes (wake_at) WHERE state = 'ACTIVE' AND wake_kind = 'TIME';
CREATE INDEX IF NOT EXISTS conversation_snoozes_tenant_idx
    ON conversation_snoozes (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS conversation_snoozes_event_idx
    ON conversation_snoozes (conversation_id) WHERE state = 'ACTIVE';
-- Public status page incidents.
--
-- Two tables:
--
--   • status_incidents       — one row per incident; status moves
--                              INVESTIGATING → IDENTIFIED → MONITORING → RESOLVED.
--   • status_incident_updates — append-only operator updates within an
--                              incident; each update can change the status.
--
-- The status page renders the union of "currently open incidents" + a
-- 90-day history. Subscribers (status_subscribers) get an email per
-- incident.create + each subsequent update.

CREATE TABLE IF NOT EXISTS status_incidents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title           TEXT NOT NULL,
    summary         TEXT,
    severity        TEXT NOT NULL DEFAULT 'MINOR'
                    CHECK (severity IN ('MINOR', 'MAJOR', 'CRITICAL', 'MAINTENANCE')),
    status          TEXT NOT NULL DEFAULT 'INVESTIGATING'
                    CHECK (status IN ('INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'POSTMORTEM')),
    affected_components TEXT[] NOT NULL DEFAULT '{}',
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_incidents_started_idx
    ON status_incidents (started_at DESC);
CREATE INDEX IF NOT EXISTS status_incidents_open_idx
    ON status_incidents (started_at DESC)
    WHERE status != 'RESOLVED';

CREATE TABLE IF NOT EXISTS status_incident_updates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    incident_id     UUID NOT NULL REFERENCES status_incidents(id) ON DELETE CASCADE,
    status          TEXT NOT NULL
                    CHECK (status IN ('INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'POSTMORTEM')),
    body            TEXT NOT NULL,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_incident_updates_incident_idx
    ON status_incident_updates (incident_id, created_at);

-- Email subscribers — each row is "send this address an email when a
-- new incident starts or an existing one updates". `verified_at` is
-- set after the user clicks the double-opt-in link, so we never email
-- someone who didn't actually request it.
CREATE TABLE IF NOT EXISTS status_subscribers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           CITEXT NOT NULL UNIQUE,
    confirmation_token TEXT NOT NULL,
    verified_at     TIMESTAMPTZ,
    unsubscribed_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_subscribers_active_idx
    ON status_subscribers (verified_at)
    WHERE verified_at IS NOT NULL AND unsubscribed_at IS NULL;
-- India DLT (Distributed Ledger Technology) registration — TRAI mandate
-- for A2P SMS to Indian numbers. Conceptually parallel to US 10DLC but
-- with a separate registry and stricter template-per-message rule.
--
-- Three tables mirror TRAI's hierarchy:
--   india_dlt_entities    — registered Principal Entity (the brand), one
--                           per operator. Comes with a PE-ID like '1101...'.
--   india_dlt_headers     — sender-ids (6-char alphanumeric for promo,
--                           10-digit numeric for transactional/OTP) — TRAI
--                           calls these "Header" registrations.
--   india_dlt_templates   — every individual message body. Each message
--                           must reference the template_id at send time;
--                           operators (Jio, Airtel, VI, BSNL) filter
--                           non-matching traffic at the SMSC.
--
-- Polling: an entity sits PENDING for ~3-5 days on TRAI, then VERIFIED.
-- Templates and headers are typically faster (hours) once the entity is
-- VERIFIED. The poller advances state by querying each operator's portal
-- (we integrate with PingConnect, JIO operator portal API).
--
-- Per-operator scrub status: every operator independently scrubs traffic
-- against their own registered template+header. We record per-operator
-- status so the dispatcher can refuse to fan out to operators that
-- haven't accepted the template yet.

CREATE TABLE IF NOT EXISTS india_dlt_entities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Principal Entity id assigned by TRAI (11-digit number, prefix '1101').
    pe_id           TEXT UNIQUE,
    legal_name      TEXT NOT NULL,
    -- Indian tax id (GSTIN or PAN) — required for entity verification.
    pan             TEXT,
    gstin           TEXT,
    -- 'LLC'|'PARTNERSHIP'|'PROPRIETORSHIP'|'GOVERNMENT'|'PUBLIC_LTD'|'OTHER'
    entity_type     TEXT NOT NULL CHECK (entity_type IN
        ('LLC','PARTNERSHIP','PROPRIETORSHIP','GOVERNMENT','PUBLIC_LTD','OTHER')),
    contact_email   TEXT NOT NULL,
    contact_phone   TEXT,
    -- 'PENDING' | 'VERIFIED' | 'REJECTED' | 'SUSPENDED' | 'BLACKLISTED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','VERIFIED','REJECTED','SUSPENDED','BLACKLISTED')),
    -- Which operator-portal API we registered through (one of: 'jio',
    -- 'airtel','vi','bsnl','vodafone','pingconnect'). Affects polling URL.
    registrar       TEXT,
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    verified_at     TIMESTAMPTZ,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS india_dlt_entities_tenant_idx
    ON india_dlt_entities (tenant_id, status);

CREATE TABLE IF NOT EXISTS india_dlt_headers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_id       UUID NOT NULL REFERENCES india_dlt_entities(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    header          TEXT NOT NULL,           -- 'COM0AI', '142010500003' etc.
    -- 'PROMO' | 'TRANS' (transactional) | 'OTP' | 'SERV' (service)
    header_type     TEXT NOT NULL CHECK (header_type IN
        ('PROMO','TRANS','OTP','SERV')),
    -- TRAI-assigned id (separate from the human-readable header).
    dlt_header_id   TEXT UNIQUE,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','SUSPENDED')),
    -- Per-operator approval state (JSONB: {'jio':'APPROVED','airtel':'PENDING'}).
    operator_status JSONB NOT NULL DEFAULT '{}',
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (entity_id, header)
);
CREATE INDEX IF NOT EXISTS india_dlt_headers_entity_idx
    ON india_dlt_headers (entity_id, status);

CREATE TABLE IF NOT EXISTS india_dlt_templates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_id       UUID NOT NULL REFERENCES india_dlt_entities(id) ON DELETE CASCADE,
    header_id       UUID NOT NULL REFERENCES india_dlt_headers(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    -- Template-id assigned by TRAI (~19 digit). Required at send time.
    dlt_template_id TEXT UNIQUE,
    -- 'PROMO'|'TRANS'|'OTP'|'SERVICE_IMPLICIT'|'SERVICE_EXPLICIT'
    template_type   TEXT NOT NULL CHECK (template_type IN
        ('PROMO','TRANS','OTP','SERVICE_IMPLICIT','SERVICE_EXPLICIT')),
    -- Body with Indian variable placeholders {#var#}. Operators do exact
    -- match minus variable spans.
    body            TEXT NOT NULL,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','SUSPENDED')),
    operator_status JSONB NOT NULL DEFAULT '{}',
    rejection_reason TEXT,
    last_polled_at  TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (header_id, body)
);
CREATE INDEX IF NOT EXISTS india_dlt_templates_header_idx
    ON india_dlt_templates (header_id, status);
CREATE INDEX IF NOT EXISTS india_dlt_templates_poll_idx
    ON india_dlt_templates (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','APPROVED');
-- invite_tokens — small lookup table for the team-invite claim flow.
-- Idempotent: safe to run during dev resets.

CREATE TABLE IF NOT EXISTS invite_tokens (
  token_hash  TEXT      PRIMARY KEY,
  tenant_id   UUID      NOT NULL,
  user_id     UUID      NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT invite_tokens_member_unique UNIQUE (tenant_id, user_id)
);

CREATE INDEX IF NOT EXISTS invite_tokens_user_idx ON invite_tokens (user_id);
CREATE INDEX IF NOT EXISTS invite_tokens_expires_idx ON invite_tokens (expires_at);
-- Auto-generated seed file for invoice_lines

CREATE TABLE IF NOT EXISTS invoice_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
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
-- Customer journey timeline.
--
-- Support agents constantly need "show me everything this customer has
-- ever done with us" — every message they received, every link they
-- clicked, every conversation thread, every survey response, every
-- billing event, every login. Existing services own each of those
-- separately; this module unifies them into one append-only timeline
-- per contact so the dashboard can render a single chronological view.
--
-- We use a fan-in pattern: every "interesting" platform action emits
-- a journey_event row via the producers in their respective modules.
-- The timeline is read-mostly + append-only, partitioned by month for
-- cheap drop on retention.

CREATE TABLE IF NOT EXISTS journey_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Free-form event identifier. Common ones we emit:
    --   message.sent / message.delivered / message.opened / message.clicked
    --   conversation.opened / conversation.closed
    --   survey.responded / csat.submitted
    --   billing.payment_succeeded / billing.payment_failed
    --   auth.login / auth.password_reset
    --   support.ticket_created / support.escalated
    --   workflow.step_completed
    kind            TEXT NOT NULL,
    -- Optional source identifiers — lets the timeline deep-link back to
    -- the originating resource.
    source_type     TEXT,
    source_id       UUID,
    channel         TEXT,
    -- Free-form payload — small (capped at ~4KB in service code) so the
    -- timeline scans stay cheap.
    payload         JSONB NOT NULL DEFAULT '{}',
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Soft tag indicating significance — 'INFO','SUCCESS','WARNING','ERROR'.
    -- Drives the icon + colour the dashboard renders.
    severity        TEXT NOT NULL DEFAULT 'INFO'
        CHECK (severity IN ('INFO','SUCCESS','WARNING','ERROR'))
);

CREATE INDEX IF NOT EXISTS journey_events_contact_timeline_idx
    ON journey_events (tenant_id, contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS journey_events_kind_idx
    ON journey_events (tenant_id, kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS journey_events_source_idx
    ON journey_events (source_type, source_id) WHERE source_id IS NOT NULL;
-- Knowledge base ingestion jobs.
--
-- Each KB connector (Notion, Confluence, Drive, Slack, web crawl,
-- file upload) runs through this job table. We need three things from
-- the schema:
--
--   1. State the worker can resume from after a crash mid-ingestion.
--   2. Per-source revisit cadence — Notion pages can change weekly;
--      a one-shot file upload never does.
--   3. Per-document diff — when a re-ingest fires, we need to know
--      which docs were added / changed / removed so we can re-embed
--      only the deltas (embedding spend matters).

CREATE TABLE IF NOT EXISTS kb_ingestion_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL,
    -- Source connector kind. New kinds get added in code; the check
    -- constraint catches typos before they cost embedding spend.
    source_kind     TEXT NOT NULL CHECK (source_kind IN
        ('NOTION','CONFLUENCE','DRIVE','SLACK','WEB','UPLOAD','GITHUB','ZENDESK')),
    -- Source-specific config (page id, repo url, channel id, etc).
    source_config_json JSONB NOT NULL,
    -- How often the worker should revisit. NULL = one-shot.
    revisit_cron    TEXT,
    -- Lifecycle.
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','PARTIAL')),
    -- Per-document counters from this run.
    docs_added      INT NOT NULL DEFAULT 0,
    docs_changed    INT NOT NULL DEFAULT 0,
    docs_removed    INT NOT NULL DEFAULT 0,
    docs_unchanged  INT NOT NULL DEFAULT 0,
    -- Cumulative embedding tokens used (for cost roll-up).
    embedding_tokens BIGINT NOT NULL DEFAULT 0,
    error_message   TEXT,
    -- The cursor lets the worker resume mid-ingestion (page-token /
    -- offset / next-link depending on connector). Null between runs.
    resume_cursor   TEXT,
    started_at      TIMESTAMPTZ,
    finished_at     TIMESTAMPTZ,
    next_revisit_at TIMESTAMPTZ,
    triggered_by    UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_kb_idx
    ON kb_ingestion_jobs (knowledge_base_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_due_idx
    ON kb_ingestion_jobs (next_revisit_at)
    WHERE status = 'COMPLETED' AND revisit_cron IS NOT NULL;
CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_running_idx
    ON kb_ingestion_jobs (status, created_at)
    WHERE status IN ('QUEUED','RUNNING');

-- Per-document state inside a KB. Survives across runs so the diff
-- engine can see "this doc was here last time but the source 404s now,
-- so it's a removal".
CREATE TABLE IF NOT EXISTS kb_documents_state (
    knowledge_base_id UUID NOT NULL,
    -- Stable id from the source (Notion page id, Drive file id, URL).
    source_doc_id   TEXT NOT NULL,
    -- Hash of the canonical body — drives change detection.
    content_sha256  TEXT NOT NULL,
    last_seen_in_job_id UUID NOT NULL REFERENCES kb_ingestion_jobs(id) ON DELETE CASCADE,
    last_embedded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (knowledge_base_id, source_doc_id)
);

CREATE INDEX IF NOT EXISTS kb_documents_state_kb_idx
    ON kb_documents_state (knowledge_base_id);
-- Knowledge base sources (what gets ingested)
CREATE TABLE IF NOT EXISTS kb_sources (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  knowledge_base_id UUID NOT NULL,
  name            TEXT NOT NULL,
  source_type     TEXT NOT NULL,    -- URL | PDF | TEXT | NOTION | CONFLUENCE | GDRIVE | SLACK
  source_url      TEXT,
  source_config   JSONB NOT NULL DEFAULT '{}',   -- connector-specific config (encrypted refs)
  status          TEXT NOT NULL DEFAULT 'PENDING',
  chunk_size      INTEGER NOT NULL DEFAULT 512,
  chunk_overlap   INTEGER NOT NULL DEFAULT 64,
  embedding_model TEXT NOT NULL DEFAULT 'text-embedding-3-small',
  last_ingested_at TIMESTAMPTZ,
  doc_count       INTEGER NOT NULL DEFAULT 0,
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kbs_type_ck   CHECK (source_type IN ('URL','PDF','TEXT','NOTION','CONFLUENCE','GDRIVE','SLACK')),
  CONSTRAINT kbs_status_ck CHECK (status IN ('PENDING','CRAWLING','PROCESSING','COMPLETED','FAILED','DISABLED'))
);
CREATE INDEX IF NOT EXISTS kbs_kb_idx      ON kb_sources(knowledge_base_id);
CREATE INDEX IF NOT EXISTS kbs_project_idx ON kb_sources(project_id);

-- Individual ingestion jobs (one per source per refresh)
CREATE TABLE IF NOT EXISTS kb_ingestion_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id       UUID NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  project_id      UUID NOT NULL,
  trigger         TEXT NOT NULL DEFAULT 'MANUAL',  -- MANUAL | SCHEDULED | WEBHOOK
  status          TEXT NOT NULL DEFAULT 'QUEUED',
  docs_found      INTEGER NOT NULL DEFAULT 0,
  docs_processed  INTEGER NOT NULL DEFAULT 0,
  chunks_created  INTEGER NOT NULL DEFAULT 0,
  embeddings_done INTEGER NOT NULL DEFAULT 0,
  error_msg       TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kij_trigger_ck CHECK (trigger  IN ('MANUAL','SCHEDULED','WEBHOOK')),
  CONSTRAINT kij_status_ck  CHECK (status   IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS kij_source_idx   ON kb_ingestion_jobs(source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kij_running_idx  ON kb_ingestion_jobs(status) WHERE status IN ('QUEUED','RUNNING');

-- Document chunks (stored in vector DB; this table is the metadata index)
CREATE TABLE IF NOT EXISTS kb_chunks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id       UUID NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  job_id          UUID NOT NULL REFERENCES kb_ingestion_jobs(id) ON DELETE CASCADE,
  doc_url         TEXT,
  doc_title       TEXT,
  chunk_index     INTEGER NOT NULL,
  content_hash    TEXT NOT NULL,          -- SHA-256 of text; dedup
  token_count     INTEGER,
  vector_id       TEXT,                   -- Qdrant point ID
  embedding_model TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_id, content_hash)        -- skip re-embedding unchanged chunks
);
CREATE INDEX IF NOT EXISTS kbc_source_idx ON kb_chunks(source_id);
CREATE INDEX IF NOT EXISTS kbc_job_idx    ON kb_chunks(job_id);

-- Source refresh schedules
CREATE TABLE IF NOT EXISTS kb_source_schedules (
  source_id       UUID PRIMARY KEY REFERENCES kb_sources(id) ON DELETE CASCADE,
  cron_expr       TEXT NOT NULL,    -- e.g. "0 2 * * *"
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  next_run_at     TIMESTAMPTZ NOT NULL,
  last_run_at     TIMESTAMPTZ,
  is_active       BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS kbss_next_run_idx ON kb_source_schedules(next_run_at) WHERE is_active = true;
-- Knowledge bases: RAG stores the AI plane embeds and queries.
-- Control plane owns metadata + ingest job lifecycle; vector writes live
-- in the AI plane (Qdrant / pgvector / Weaviate).

CREATE TABLE knowledge_bases (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  name            VARCHAR(80)   NOT NULL,
  description     VARCHAR(280),
  embed_model     VARCHAR(80)   NOT NULL DEFAULT 'bge-large-en-v1.5',
  embed_dims      INT           NOT NULL DEFAULT 1024,
  vector_store    VARCHAR(40)   NOT NULL DEFAULT 'qdrant'
                                CHECK (vector_store IN ('qdrant','pgvector','weaviate')),
  status          VARCHAR(20)   NOT NULL DEFAULT 'PROVISIONING'
                                CHECK (status IN ('PROVISIONING','READY','ERROR','DELETING')),
  doc_count       INT           NOT NULL DEFAULT 0,
  chunk_count     INT           NOT NULL DEFAULT 0,
  last_ingest_at  TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

CREATE INDEX ON knowledge_bases (tenant_id, project_id) WHERE deleted_at IS NULL;
CREATE INDEX ON knowledge_bases (tenant_id, status)      WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE knowledge_documents (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  knowledge_base_id UUID          NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  source            VARCHAR(20)   NOT NULL
                                  CHECK (source IN
                                    ('UPLOAD','URL','NOTION','CONFLUENCE',
                                     'GDRIVE','SLACK_EXPORT','S3','WEBHOOK')),
  title             VARCHAR(255),
  uri               TEXT,
  content_type      VARCHAR(100),
  byte_size         BIGINT,
  ingest_status     VARCHAR(20)   NOT NULL DEFAULT 'PENDING'
                                  CHECK (ingest_status IN
                                    ('PENDING','PROCESSING','READY','ERROR','DELETED')),
  chunk_count       INT           NOT NULL DEFAULT 0,
  error_message     TEXT,
  metadata_json     JSONB,
  ingested_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON knowledge_documents (knowledge_base_id, ingest_status);
CREATE INDEX ON knowledge_documents (knowledge_base_id, created_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE knowledge_search_logs (
  id                UUID          DEFAULT gen_random_uuid(),
  knowledge_base_id UUID          NOT NULL,
  query_text        TEXT          NOT NULL,
  top_k             SMALLINT      NOT NULL DEFAULT 5,
  result_count      SMALLINT      NOT NULL DEFAULT 0,
  latency_ms        INT,
  caller_type       VARCHAR(40),  -- 'agent' | 'api' | 'dashboard'
  searched_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (id, searched_at)
) PARTITION BY RANGE (searched_at);

CREATE TABLE knowledge_search_logs_default
  PARTITION OF knowledge_search_logs DEFAULT;

CREATE INDEX ON knowledge_search_logs (knowledge_base_id, searched_at DESC);
CREATE INDEX ON knowledge_search_logs (searched_at DESC);
-- Auto-generated seed file for knowledge_search_logs

CREATE TABLE IF NOT EXISTS knowledge_search_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
-- Auto-generated seed file for link_policies

CREATE TABLE IF NOT EXISTS link_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  project_id UUID NOT NULL,
  verdict VARCHAR(50) NOT NULL,
  pattern TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS link_policies_tenant_project_idx ON link_policies(tenant_id, project_id);
-- Per-provider per-model price + latency cards.
--
-- The LLM gateway picker reads these rows to pick the cheapest /
-- fastest / most-balanced model that satisfies a request's
-- capability constraints (context window, tools, vision, etc.).
-- Rates are denormalised micros-USD per million tokens so we can do
-- cost math in integers and avoid float drift in usage rollups.
-- Latency is a rolling p50 in milliseconds — populated by a
-- background job that aggregates the last 1h of agent_run_steps
-- and writes back here.

CREATE TABLE llm_model_cards (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  provider           VARCHAR(40)  NOT NULL,
  model_id           VARCHAR(80)  NOT NULL,
  display_name       VARCHAR(120) NOT NULL,
  context_window     INT          NOT NULL,
  -- Capability tags ("chat", "vision", "tools", "json_mode", "fast").
  -- The picker filters candidates by the request's required tags.
  capabilities       TEXT[]       NOT NULL DEFAULT '{}',
  input_micros_per_mtok   BIGINT  NOT NULL,
  output_micros_per_mtok  BIGINT  NOT NULL,
  -- Rolling latency observation. NULL until the aggregator has data.
  p50_latency_ms     INT,
  p95_latency_ms     INT,
  -- Operator can disable a row without dropping it (e.g. provider outage).
  enabled            BOOLEAN      NOT NULL DEFAULT TRUE,
  notes              TEXT,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (provider, model_id)
);

CREATE INDEX ix_llm_model_cards_enabled
  ON llm_model_cards (enabled, provider) WHERE enabled = TRUE;

-- Seed rows for the providers wired in the gateway today. Prices are
-- list-price snapshots; the rotation job refreshes them from a config
-- file in production. Latency columns intentionally NULL — the
-- aggregator fills them as real traffic flows.

INSERT INTO llm_model_cards
  (provider, model_id, display_name, context_window, capabilities,
   input_micros_per_mtok, output_micros_per_mtok)
VALUES
  ('anthropic', 'claude-opus-4-7',   'Claude Opus 4.7',   1000000,
   ARRAY['chat','vision','tools','json_mode'], 15000000, 75000000),
  ('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6', 200000,
   ARRAY['chat','vision','tools','json_mode','fast'], 3000000, 15000000),
  ('anthropic', 'claude-haiku-4-5',  'Claude Haiku 4.5',  200000,
   ARRAY['chat','tools','fast'], 800000, 4000000),
  ('openai',    'gpt-4o',            'GPT-4o',            128000,
   ARRAY['chat','vision','tools','json_mode'], 2500000, 10000000),
  ('openai',    'gpt-4o-mini',       'GPT-4o mini',       128000,
   ARRAY['chat','tools','fast'], 150000, 600000),
  ('google',    'gemini-2.5-pro',    'Gemini 2.5 Pro',    2000000,
   ARRAY['chat','vision','tools','json_mode'], 1250000, 10000000),
  ('mistral',   'mistral-large',     'Mistral Large',     128000,
   ARRAY['chat','tools'], 2000000, 6000000)
ON CONFLICT (provider, model_id) DO NOTHING;
-- Lookup cache. Phone + email lookup results are stable enough that a
-- 7-day cache pays for itself many times over (LRN dips and provider
-- API calls cost real money). We key on `cache_key` (tenant-scoped)
-- so each customer sees their own results, and we keep the result blob
-- as JSONB so the schema doesn't need to track which fields a given
-- provider returned.

CREATE TABLE IF NOT EXISTS lookup_cache (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cache_key     TEXT NOT NULL,                -- "phone:+1555..." or "email:alice@..."
    result_json   JSONB NOT NULL,
    cached_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, cache_key)
);

CREATE INDEX IF NOT EXISTS lookup_cache_age_idx
    ON lookup_cache (cached_at);
-- Brand media library.
--
-- Marketers want a single place to upload, tag, and reuse images + GIFs +
-- short video across templates, MMS, WhatsApp media, push images. The
-- uploads module already handles the raw S3 upload + signed URL flow;
-- this module is the *catalog* — display name, tags, folder, usage
-- references, dimensions/duration so the editor can validate at insert
-- time ("WhatsApp template requires a square image").
--
-- We don't store the bytes — those live in the existing storage_objects
-- table behind uploads. media_library_items is a metadata-only catalog
-- pointing into uploads via storage_object_id.

CREATE TABLE IF NOT EXISTS media_library_folders (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    parent_id       UUID REFERENCES media_library_folders(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- Materialized full path for breadcrumb rendering ("Brand/Logos/Q4").
    full_path       TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, full_path)
);

CREATE INDEX IF NOT EXISTS media_library_folders_tenant_idx
    ON media_library_folders (tenant_id, parent_id);

CREATE TABLE IF NOT EXISTS media_library_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    folder_id       UUID REFERENCES media_library_folders(id) ON DELETE SET NULL,
    -- The storage object holding the bytes. Owned by the uploads module.
    storage_object_id UUID NOT NULL,
    name            TEXT NOT NULL,
    -- 'IMAGE','GIF','VIDEO','AUDIO','DOCUMENT'.
    kind            TEXT NOT NULL CHECK (kind IN ('IMAGE','GIF','VIDEO','AUDIO','DOCUMENT')),
    mime_type       TEXT NOT NULL,
    bytes           BIGINT NOT NULL,
    -- Dimensions for IMAGE/GIF/VIDEO. NULL for AUDIO/DOCUMENT.
    width_px        INTEGER,
    height_px       INTEGER,
    duration_ms     INTEGER,
    -- SHA-256 of the file body. Reuploads of the same asset short-circuit
    -- to the existing storage_object_id, so we never store the same bytes
    -- twice.
    content_sha256  TEXT NOT NULL,
    tags            TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Optional alt text. Required for accessibility on email + dashboard.
    alt_text        TEXT,
    -- Reference counter — incremented when a template/campaign/etc.
    -- starts using this asset, decremented when the reference is removed.
    -- Soft-delete refuses to drop items with reference_count > 0.
    reference_count INTEGER NOT NULL DEFAULT 0,
    archived        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS media_library_items_folder_idx
    ON media_library_items (tenant_id, folder_id, archived);
CREATE INDEX IF NOT EXISTS media_library_items_tags_idx
    ON media_library_items USING GIN (tags);
CREATE UNIQUE INDEX IF NOT EXISTS media_library_items_dedupe_idx
    ON media_library_items (tenant_id, content_sha256) WHERE archived = FALSE;

-- Usage references — denormalized for "where is this asset used?" view.
CREATE TABLE IF NOT EXISTS media_library_references (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id         UUID NOT NULL REFERENCES media_library_items(id) ON DELETE CASCADE,
    -- 'TEMPLATE','CAMPAIGN','WHATSAPP_TEMPLATE','PUSH_NOTIFICATION', etc.
    resource_type   TEXT NOT NULL,
    resource_id     UUID NOT NULL,
    -- Optional context inside the resource ("header image", "cta button").
    context         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (item_id, resource_type, resource_id, context)
);
-- Media transcoder.
--
-- Channels have wildly different media constraints. WhatsApp template
-- images must be ≤5MB and JPEG/PNG. MMS caps depend on US carrier and
-- top out at 600KB. RCS allows video but ≤100MB. iOS recipients send
-- HEIC, which Android can't read.
--
-- This module tracks transcode jobs that take a source media item and
-- produce a normalized variant tagged with the *target channel + spec*
-- it satisfies. The variant lives in storage and is wired into the
-- media-library catalog via a `derived_from_id` pointer.
--
-- The transcoder *worker* itself is a Go service running ffmpeg /
-- libvips — we only model the job queue + variant registry here.

CREATE TABLE IF NOT EXISTS media_transcode_specs (
    id              TEXT PRIMARY KEY,
    description     TEXT NOT NULL,
    target_kind     TEXT NOT NULL CHECK (target_kind IN ('IMAGE','VIDEO','AUDIO')),
    -- Constraints encoded as JSON for flexibility.
    --   { max_bytes: 5000000, mime: 'image/jpeg', max_width_px: 1600,
    --     max_height_px: 1600, max_duration_ms: 15000 }
    constraints     JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stable spec catalog — seeded once with the well-known channel specs.
INSERT INTO media_transcode_specs (id, description, target_kind, constraints) VALUES
    ('whatsapp_template_image',
     'WhatsApp template image (≤5MB, JPEG/PNG, ≤1600px)',
     'IMAGE',
     '{"max_bytes":5000000,"mime":"image/jpeg","max_width_px":1600,"max_height_px":1600}'::jsonb),
    ('mms_us_image',
     'US MMS image (≤600KB JPEG)',
     'IMAGE',
     '{"max_bytes":600000,"mime":"image/jpeg","max_width_px":1280,"max_height_px":1280}'::jsonb),
    ('rcs_video',
     'RCS video (≤100MB H.264)',
     'VIDEO',
     '{"max_bytes":104857600,"mime":"video/mp4","max_duration_ms":60000}'::jsonb),
    ('push_image',
     'Push notification image (≤1MB)',
     'IMAGE',
     '{"max_bytes":1048576,"mime":"image/jpeg","max_width_px":1024,"max_height_px":512}'::jsonb)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS media_transcode_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Source — must be a media_library_items row.
    source_item_id  UUID NOT NULL,
    spec_id         TEXT NOT NULL REFERENCES media_transcode_specs(id),
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED_ALREADY_OK'
    -- — SKIPPED is returned when the source already satisfies the spec.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED','SKIPPED_ALREADY_OK')),
    -- The transcoded output, if completed.
    derived_item_id UUID,
    -- ffmpeg/libvips stderr tail for debug, capped at 4KB.
    error_message   TEXT,
    duration_ms     INTEGER,
    triggered_by    UUID,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_item_id, spec_id)
);

CREATE INDEX IF NOT EXISTS media_transcode_jobs_due_idx
    ON media_transcode_jobs (state, created_at) WHERE state = 'QUEUED';
CREATE INDEX IF NOT EXISTS media_transcode_jobs_tenant_idx
    ON media_transcode_jobs (tenant_id, created_at DESC);
-- Inbound MMS / media attachment storage.
--
-- Attachments arrive on three channels — MMS (SMS with media), email
-- (inline + non-inline), WhatsApp (media messages), social DMs. We
-- normalize them into a single `message_attachments` table so the
-- conversation pane renders them the same regardless of source.
--
-- The actual blob lives in S3 (or MinIO for self-host). This row only
-- holds the metadata + a reference. Signed URLs are minted on read,
-- 15-minute TTL — long enough for the dashboard to display, short
-- enough that scraping the underlying object store is impractical.
--
-- Inbound flow:
--   1. Provider webhook (Twilio MMS, SES inbound, etc) lands at the
--      inbound-receiver service.
--   2. Receiver downloads the media to S3, computes the SHA-256, and
--      INSERTs an attachment row referencing the S3 key.
--   3. The Message row's `payloadJson.attachmentIds` lists the rows.
--
-- Virus-scan plumbing: `scan_status` defaults to PENDING; an async
-- worker picks up rows in (PENDING, scanning_at IS NULL) and runs
-- ClamAV. The dashboard refuses to render previews for status =
-- INFECTED rows.

CREATE TABLE IF NOT EXISTS message_attachments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    message_id      UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    direction       TEXT NOT NULL CHECK (direction IN ('INBOUND','OUTBOUND')),
    s3_bucket       TEXT NOT NULL,
    s3_key          TEXT NOT NULL,
    size_bytes      BIGINT NOT NULL,
    content_type    TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    filename        TEXT,
    width           INT,
    height          INT,
    duration_ms     INT,
    scan_status     TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (scan_status IN ('PENDING', 'CLEAN', 'INFECTED', 'ERROR')),
    scan_detail     TEXT,
    scanned_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS message_attachments_message_idx
    ON message_attachments (message_id);
CREATE INDEX IF NOT EXISTS message_attachments_tenant_idx
    ON message_attachments (tenant_id, project_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS message_attachments_dedup_idx
    ON message_attachments (project_id, sha256, message_id);
-- Core message + message-event tables.
-- messages: one row per send/receive request.
-- message_events: append-only status timeline — every state transition,
-- provider callback, delivery receipt, click, open, bounce.
-- Partitioned by occurred_at for efficient time-range queries and
-- cheap per-project retention enforcement via partition drop.

CREATE TABLE IF NOT EXISTS messages (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL,
  project_id          UUID          NOT NULL,
  channel             VARCHAR(20)   NOT NULL
                                    CHECK (channel IN
                                      ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                       'PUSH','IN_APP','SOCIAL_DM')),
  direction           VARCHAR(10)   NOT NULL
                                    CHECK (direction IN ('OUTBOUND','INBOUND')),
  status              VARCHAR(20)   NOT NULL DEFAULT 'QUEUED'
                                    CHECK (status IN
                                      ('QUEUED','DISPATCHING','SENT','DELIVERED',
                                       'READ','FAILED','BOUNCED','CANCELLED')),
  idempotency_key     VARCHAR(255),
  to_identifier       VARCHAR(320),
  from_identifier     VARCHAR(320),
  subject             VARCHAR(998),
  body_preview        VARCHAR(255),
  provider            VARCHAR(40),
  provider_message_id VARCHAR(255),
  template_id         UUID,
  campaign_id         UUID,
  contact_id          UUID,
  cost_micros_usd     BIGINT,
  metadata_json       JSONB,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_idempotency_unique
  ON messages (tenant_id, project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_tenant_id_project_id_created_at_idx ON messages (tenant_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_tenant_id_project_id_channel_created_at_idx ON messages (tenant_id, project_id, channel, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_tenant_id_project_id_contact_id_created_at_idx ON messages (tenant_id, project_id, contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_tenant_id_project_id_campaign_id_created_at_idx ON messages (tenant_id, project_id, campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_provider_message_id_idx ON messages (provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE message_events (
  id                UUID        DEFAULT gen_random_uuid(),
  message_id        UUID        NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  tenant_id         UUID,
  project_id        UUID,
  kind              VARCHAR(40) NOT NULL
                                CHECK (kind IN
                                  ('CREATED','ENQUEUED','DISPATCH_STARTED','DISPATCHING',
                                   'ACCEPTED','QUEUED','PROVIDER_ACCEPTED','PROVIDER_REJECTED',
                                   'SENT','DELIVERED','DELIVERY_RECEIPT',
                                   'READ','OPENED','CLICKED','REPLY_RECEIVED',
                                   'BOUNCED','UNSUBSCRIBED','COMPLAINT','COMPLAINED',
                                   'FAILED','RETRY_SCHEDULED','CANCELLED','EXPIRED')),
  source            VARCHAR(60),             -- 'api' | 'provider-webhook' | 'scheduler' | 'tracker'
  provider_event_id VARCHAR(255),
  occurred_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  details_json      JSONB,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE message_events_default PARTITION OF message_events DEFAULT;

CREATE INDEX ON message_events (message_id, occurred_at DESC);
CREATE INDEX ON message_events (tenant_id, project_id, message_id, occurred_at DESC);
CREATE INDEX ON message_events (tenant_id, project_id, occurred_at DESC);
CREATE INDEX ON message_events (tenant_id, project_id, kind, occurred_at DESC);
CREATE INDEX ON message_events (provider_event_id)
  WHERE provider_event_id IS NOT NULL;

-- Message retry policies and DLQ management.
--
-- The Go dispatchers follow a simple hardcoded retry schedule today. This
-- module lets operators define per-tenant / per-channel retry policies so
-- product teams can customise retries without a code deploy:
--   • max_attempts, initial_delay_ms, backoff_multiplier, max_delay_ms
--   • Which canonical error codes are retryable (inherits from
--     provider_error_codes table; can override here)
--   • DLQ TTL: how long a failed message sits in the DLQ before auto-discard
--
-- DLQ entries land here when a message exhausts all retries. The dashboard
-- surfaces them for manual retry or discard. Retry attempts are logged for
-- audit (TCPA/GDPR: "we tried to send X times before stopping").

CREATE TABLE IF NOT EXISTS message_retry_policies (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    -- NULL = applies to all projects in tenant.
    project_id          UUID,
    -- Channel this policy applies to ('sms','email','whatsapp', etc.)
    -- NULL = applies to all channels.
    channel             TEXT,
    name                TEXT NOT NULL,
    -- Maximum delivery attempts (including the initial send).
    max_attempts        INTEGER NOT NULL DEFAULT 3
        CHECK (max_attempts BETWEEN 1 AND 20),
    -- Delay before first retry (ms).
    initial_delay_ms    INTEGER NOT NULL DEFAULT 60000,   -- 1 min
    -- Exponential backoff multiplier (1.0 = constant interval).
    backoff_multiplier  NUMERIC(4,2) NOT NULL DEFAULT 2.0,
    -- Cap on delay between retries (ms).
    max_delay_ms        INTEGER NOT NULL DEFAULT 3600000, -- 1 hour
    -- Add random jitter ±jitter_pct % to delay.
    jitter_pct          INTEGER NOT NULL DEFAULT 20
        CHECK (jitter_pct BETWEEN 0 AND 100),
    -- Canonical error codes considered retryable for this policy.
    -- NULL = use provider_error_codes.retryable flag directly.
    retryable_codes     TEXT[],
    -- How long a DLQ entry lives before auto-discard (seconds).
    dlq_ttl_seconds     INTEGER NOT NULL DEFAULT 604800, -- 7 days
    enabled             BOOLEAN NOT NULL DEFAULT TRUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_retry_policies_tenant_idx
    ON message_retry_policies (tenant_id, channel, enabled);

-- DLQ entries: messages that exhausted all retry attempts.
CREATE TABLE IF NOT EXISTS message_dlq_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Original message ID from the messages table.
    message_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    provider        TEXT,
    -- Last error from the provider.
    last_error_code TEXT,
    last_error_msg  TEXT,
    canonical_code  TEXT,           -- from provider_error_codes normalization
    -- Number of delivery attempts made before giving up.
    attempts        INTEGER NOT NULL DEFAULT 0,
    -- 'PENDING_REVIEW' | 'RETRIED' | 'DISCARDED' | 'AUTO_DISCARDED'
    status          TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
        CHECK (status IN
            ('PENDING_REVIEW','RETRIED','DISCARDED','AUTO_DISCARDED')),
    -- Original message payload snapshot (for re-send without re-fetching).
    payload_snapshot JSONB NOT NULL DEFAULT '{}',
    entered_dlq_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ,
    resolved_at     TIMESTAMPTZ,
    resolved_by     UUID,
    resolve_note    TEXT
);
CREATE INDEX IF NOT EXISTS message_dlq_entries_tenant_status_idx
    ON message_dlq_entries (tenant_id, status, entered_dlq_at DESC);
CREATE INDEX IF NOT EXISTS message_dlq_entries_expiry_idx
    ON message_dlq_entries (expires_at)
    WHERE status = 'PENDING_REVIEW';

-- Retry attempt log: one row per delivery attempt for audit.
CREATE TABLE IF NOT EXISTS message_retry_attempts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    message_id      UUID NOT NULL,
    attempt_num     INTEGER NOT NULL,
    provider        TEXT,
    -- 'SUCCESS' | 'FAILED' | 'SKIPPED'
    outcome         TEXT NOT NULL CHECK (outcome IN ('SUCCESS','FAILED','SKIPPED')),
    error_code      TEXT,
    error_message   TEXT,
    duration_ms     INTEGER,
    attempted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_retry_attempts_message_idx
    ON message_retry_attempts (message_id, attempt_num);
-- Message templates + versioning.
-- Templates define channel content. Each template has one or more
-- versioned snapshots; active_version_id is set on publish.
-- variants_json holds per-channel content (subject, body, html, mjml, etc.)
-- keyed by channel name. locales_json holds locale overrides keyed by BCP-47 tag.

CREATE TABLE message_templates (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  slug              VARCHAR(80),
  description       TEXT,
  category          VARCHAR(40),
  tags              TEXT[]        NOT NULL DEFAULT '{}',
  active_version_id UUID,
  created_by        UUID,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

CREATE UNIQUE INDEX message_templates_slug_unique
  ON message_templates (project_id, slug)
  WHERE deleted_at IS NULL AND slug IS NOT NULL;

CREATE INDEX ON message_templates (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE template_versions (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id    UUID          NOT NULL REFERENCES message_templates(id) ON DELETE CASCADE,
  version        INT           NOT NULL DEFAULT 1,
  status         VARCHAR(20)   NOT NULL DEFAULT 'DRAFT'
                               CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  variants_json  JSONB         NOT NULL DEFAULT '{}',
  locales_json   JSONB         NOT NULL DEFAULT '{}',
  variables_json JSONB         NOT NULL DEFAULT '[]',
  published_at   TIMESTAMPTZ,
  published_by   UUID,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (template_id, version)
);

CREATE INDEX ON template_versions (template_id, status);
CREATE INDEX ON template_versions (template_id, version DESC);

ALTER TABLE message_templates
  ADD CONSTRAINT fk_active_version
    FOREIGN KEY (active_version_id)
    REFERENCES template_versions(id)
    DEFERRABLE INITIALLY DEFERRED;
-- Multi-language template variants.
--
-- Templates already exist as canonical English bodies. Real-world
-- senders need to deliver the *same template* in 8+ languages depending
-- on the recipient's locale. We treat each language as a variant of
-- the parent template — same merge fields, same DOM, different body —
-- so the dispatcher just needs to pick the right variant at send time.
--
-- Resolution order at send time:
--   1. Exact recipient locale ("fr-CA")
--   2. Language only ("fr")
--   3. Tenant default fallback locale (configurable, defaults to "en")
--   4. The template's English body (failsafe)
--
-- Translations may be machine-generated; we mark whether the body has
-- been reviewed by a human so the dashboard can surface "n unreviewed
-- translations".

CREATE TABLE IF NOT EXISTS template_translations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    locale          TEXT NOT NULL,                  -- 'en','en-US','fr','fr-CA','ja',...
    subject         TEXT,
    body            TEXT NOT NULL,
    -- 'HUMAN' (authored or reviewed by a person), 'MACHINE' (untouched
    -- LLM/MT output), 'IMPORTED' (came from a Crowdin / Lokalise feed).
    source          TEXT NOT NULL DEFAULT 'HUMAN'
        CHECK (source IN ('HUMAN','MACHINE','IMPORTED')),
    reviewed        BOOLEAN NOT NULL DEFAULT FALSE,
    reviewed_by     UUID,
    reviewed_at     TIMESTAMPTZ,
    -- Stable hash of (subject, body) used to short-circuit re-translation
    -- when the canonical template hasn't drifted since last MT run.
    fingerprint     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (template_id, locale)
);

CREATE INDEX IF NOT EXISTS template_translations_tenant_idx
    ON template_translations (tenant_id, template_id);
CREATE INDEX IF NOT EXISTS template_translations_unreviewed_idx
    ON template_translations (tenant_id, reviewed) WHERE reviewed = FALSE;

-- Per-tenant fallback locale config. One row per tenant; if absent we
-- fall back to 'en' in service code.
CREATE TABLE IF NOT EXISTS tenant_locale_settings (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    fallback_locale TEXT NOT NULL DEFAULT 'en',
    supported_locales TEXT[] NOT NULL DEFAULT ARRAY['en']::TEXT[],
    machine_translate_provider TEXT,         -- 'GOOGLE','DEEPL','OPENAI','none'
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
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
-- Number masking proxy — Uber-style anonymized two-party conversations.
--
-- Use case: a marketplace (food delivery, ride-share, classifieds) wants
-- the buyer and seller to be able to call/text each other WITHOUT
-- sharing personal numbers. We allocate a proxy number; calls to it
-- forward to the other party, with the proxy as caller-ID.
--
-- Lifecycle:
--   1. Marketplace creates a Session with (partyA, partyB, expiresAt).
--   2. We allocate a proxy number from the pool — preferring one not used
--      between this pair recently (so an old session's leftover SMS
--      doesn't surface in the new conversation).
--   3. Both parties dial the proxy. The voice/SMS dispatcher looks up
--      the session by (proxy_number, calling_party) and bridges to the
--      other party. Inbound to the proxy from a NON-participant rejects.
--   4. At expiresAt the session moves EXPIRED and the proxy returns to
--      the pool. The full message_log is retained for the configured
--      retention window for support/dispute resolution.
--
-- This is a regulated product in some jurisdictions; we record consent
-- (party A and B knew their contact info was being masked) at creation.

CREATE TABLE IF NOT EXISTS proxy_pool_numbers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone_number    TEXT NOT NULL UNIQUE,        -- E.164
    country_code    TEXT NOT NULL,
    capabilities    TEXT[] NOT NULL DEFAULT '{}',  -- e.g. ['SMS','VOICE','MMS']
    -- 'AVAILABLE' | 'IN_USE' | 'COOLDOWN' (recently used; can't recycle yet)
    --   | 'RETIRED'
    status          TEXT NOT NULL DEFAULT 'AVAILABLE'
        CHECK (status IN ('AVAILABLE','IN_USE','COOLDOWN','RETIRED')),
    -- When the most-recent session that used this number ended; used for
    -- cooldown gating so we don't recycle too aggressively.
    last_released_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_pool_status_idx
    ON proxy_pool_numbers (status, country_code, last_released_at NULLS FIRST);

CREATE TABLE IF NOT EXISTS proxy_sessions_v2 (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- Pool number assigned to this session.
    proxy_number_id UUID NOT NULL REFERENCES proxy_pool_numbers(id) ON DELETE RESTRICT,
    proxy_number    TEXT NOT NULL,            -- denormalized for fast dispatcher lookup
    -- Party identifiers — opaque strings the marketplace assigns
    -- (could be a user-id, an order-id, anything).
    party_a_ref     TEXT NOT NULL,
    party_a_number  TEXT NOT NULL,            -- the real number we'll bridge to
    party_b_ref     TEXT NOT NULL,
    party_b_number  TEXT NOT NULL,
    -- Recording opt-in flag. Per-jurisdiction one-party / two-party
    -- consent rules apply; the marketplace asserts it.
    record_calls    BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'ACTIVE' | 'EXPIRED' | 'TERMINATED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','EXPIRED','TERMINATED')),
    -- TTL — session auto-expires here. Common: 30 days for marketplace
    -- order completion + dispute window.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Optional: end early when both parties have confirmed delivery.
    terminated_at   TIMESTAMPTZ,
    termination_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_active_idx
    ON proxy_sessions_v2 (status, expires_at)
    WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_proxy_idx
    ON proxy_sessions_v2 (proxy_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_tenant_idx
    ON proxy_sessions_v2 (tenant_id, project_id, created_at DESC);

-- Per-leg log — every call leg / SMS in the session. Compliance auditors
-- + customer disputes both read this. Retained 90d default, configurable.
CREATE TABLE IF NOT EXISTS proxy_session_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID NOT NULL REFERENCES proxy_sessions_v2(id) ON DELETE CASCADE,
    -- 'SMS' | 'VOICE' | 'MMS' | 'BLOCKED' (3rd-party tried to reach proxy)
    event_kind      TEXT NOT NULL,
    direction       TEXT NOT NULL CHECK (direction IN ('A_TO_B','B_TO_A','OUTSIDER')),
    from_number     TEXT,
    to_number       TEXT,
    duration_sec    INTEGER,
    -- Body is encrypted at rest with the tenant DEK when stored.
    body_enc        TEXT,
    recording_key   TEXT,
    -- 'BRIDGED' | 'REJECTED' | 'FAILED'
    outcome         TEXT NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_session_events_session_idx
    ON proxy_session_events (session_id, occurred_at DESC);
-- Number porting — port-in (move a number TO us) and port-out (let
-- a customer take their number to another provider).
--
-- Port-in (the lucrative direction): customer authorizes us to take over
-- their existing number. We submit an LOA (Letter of Authorization) + a
-- recent bill to our upstream provider (Twilio, Bandwidth, Telnyx). They
-- coordinate with the losing carrier, get FOC (Firm Order Commitment),
-- and on the FOC date the number physically moves. Typical timeline:
-- 5–10 business days for US, 15+ for international.
--
-- Port-out (regulatorily mandatory): we MUST honor port-out requests; the
-- FCC requires this. A losing carrier (us) cannot reject for "non-payment"
-- as of 2018. We just verify the requester matches the number's billing
-- contact and then approve.
--
-- The state machine is intentionally explicit because each transition is
-- evidence-bearing (LOA filed, FOC granted, customer notified). Compliance
-- audits inspect this table.

CREATE TABLE IF NOT EXISTS number_port_requests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    -- 'PORT_IN' (TO us) | 'PORT_OUT' (FROM us)
    direction           TEXT NOT NULL CHECK (direction IN ('PORT_IN','PORT_OUT')),
    -- E.164 phone number being ported.
    phone_number        TEXT NOT NULL,
    -- The sender row this port is associated with (target for port-in;
    -- source for port-out).
    sender_id           UUID,
    -- Losing carrier (for port-in) or gaining carrier (for port-out).
    other_carrier       TEXT,
    other_account_number TEXT,
    other_pin           TEXT,
    -- Service address required by NANP rules (for US port-ins).
    service_address     JSONB,
    -- Authorized contact details on the LOA.
    authorized_name     TEXT NOT NULL,
    authorized_email    TEXT,
    authorized_phone    TEXT,
    -- 'DRAFT' | 'SUBMITTED' | 'PENDING_DOCS' | 'FOC_GRANTED' | 'COMPLETED'
    --   | 'REJECTED' | 'CANCELED' | 'EXCEPTION'
    status              TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SUBMITTED','PENDING_DOCS','FOC_GRANTED',
                          'COMPLETED','REJECTED','CANCELED','EXCEPTION')),
    -- Upstream provider's port ticket id (for tracking).
    upstream_ticket_id  TEXT,
    -- FOC date — when the port actually executes. Set when upstream grants.
    foc_at              TIMESTAMPTZ,
    -- Reason for REJECTED or EXCEPTION states.
    rejection_reason    TEXT,
    -- LOA + bill PDF references in object storage (S3 keys).
    loa_document_key    TEXT,
    bill_document_key   TEXT,
    -- Free-form notes from the porting agent.
    notes               TEXT,
    submitted_at        TIMESTAMPTZ,
    completed_at        TIMESTAMPTZ,
    canceled_at         TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS number_port_requests_tenant_idx
    ON number_port_requests (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS number_port_requests_active_idx
    ON number_port_requests (status, foc_at)
    WHERE status IN ('SUBMITTED','PENDING_DOCS','FOC_GRANTED');
CREATE UNIQUE INDEX IF NOT EXISTS number_port_requests_active_number_idx
    ON number_port_requests (phone_number)
    WHERE status IN ('SUBMITTED','PENDING_DOCS','FOC_GRANTED');

-- Per-step history: every state change writes one row. Useful for
-- compliance ("show me the chain of custody for this port") and for
-- post-incident analysis when a port goes sideways.
CREATE TABLE IF NOT EXISTS number_port_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id      UUID NOT NULL REFERENCES number_port_requests(id) ON DELETE CASCADE,
    -- 'STATUS_CHANGE' | 'NOTE' | 'UPSTREAM_UPDATE' | 'DOCS_RECEIVED' | 'CUSTOMER_NOTIFIED'
    event_type      TEXT NOT NULL,
    from_status     TEXT,
    to_status       TEXT,
    actor_id        UUID,
    actor_kind      TEXT,        -- 'tenant_member' | 'upstream_webhook' | 'system'
    message         TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS number_port_events_request_idx
    ON number_port_events (request_id, created_at DESC);
-- OAuth app registry — third-party apps connecting on behalf of tenants.
--
-- Distinct from `auth.prisma`'s `ApiKey` (server-to-server, no user
-- context) and from `sso/` (workforce identity into the dashboard).
-- This is the "Connect to Salesforce" / "Authorize Zapier" flow: a
-- 3rd-party app registers once globally and tenants grant it scoped
-- access via OAuth 2.0 authorization-code flow.
--
-- Two tables:
--   oauth_apps         — the developer's app registration (global)
--   oauth_grants       — a tenant's authorization of an app + the
--                        refresh-token-backed access pair

CREATE TABLE IF NOT EXISTS oauth_apps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The developer who owns this app. Refers to the same Tenant pool
    -- (most apps are built by Com0 customers integrating into other
    -- customers' tenants).
    owner_tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    homepage_url    TEXT,
    logo_url        TEXT,
    -- Public client id; safe to embed in JS bundles.
    client_id       TEXT NOT NULL UNIQUE,
    -- bcrypt-hashed secret. Cleartext is returned ONCE at creation
    -- and never again — the developer copies it into their secrets
    -- manager. Rotation is a separate flow.
    client_secret_hash TEXT NOT NULL,
    -- HTTPS-only callback URLs. We refuse the authorize step if the
    -- proposed redirect_uri isn't an exact prefix match against one
    -- of these (no scheme/host smuggling).
    redirect_uris   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Comma-separated scope catalog this app may *request*. The actual
    -- scopes granted are still subject to tenant approval per-grant.
    allowed_scopes  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- 'INTERNAL' (com0-only, listed in trust portal as a 1st-party
    -- integration) | 'VERIFIED' (developer passed our review) | 'COMMUNITY'.
    visibility      TEXT NOT NULL DEFAULT 'COMMUNITY'
        CHECK (visibility IN ('INTERNAL','VERIFIED','COMMUNITY')),
    -- 'ACTIVE' | 'SUSPENDED' (we found abuse) | 'ARCHIVED' (developer
    -- shut it down). Affects whether new grants are allowed and whether
    -- existing grants still authenticate.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','SUSPENDED','ARCHIVED')),
    suspension_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS oauth_apps_owner_idx
    ON oauth_apps (owner_tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_apps_visibility_idx
    ON oauth_apps (visibility, status);

CREATE TABLE IF NOT EXISTS oauth_grants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    app_id          UUID NOT NULL REFERENCES oauth_apps(id) ON DELETE CASCADE,
    -- The user who clicked "Authorize". The grant survives them leaving
    -- the org (transferred to org ownership) but we keep the audit trail.
    authorized_by   UUID NOT NULL,
    scopes          TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Hashed refresh token. The cleartext is returned to the app at
    -- exchange time; rotation issues a new one.
    refresh_token_hash TEXT NOT NULL,
    refresh_rotated_at TIMESTAMPTZ,
    -- Latest access token's hash + expiry. Short-lived (1h).
    access_token_hash TEXT,
    access_expires_at TIMESTAMPTZ,
    -- Revocation: either side can sever the grant. Once revoked, both
    -- token types stop verifying.
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID,
    revocation_reason TEXT,
    last_used_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, app_id)         -- one grant per (tenant, app)
);

CREATE INDEX IF NOT EXISTS oauth_grants_app_idx
    ON oauth_grants (app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_grants_tenant_active_idx
    ON oauth_grants (tenant_id, revoked_at);
-- Tenant onboarding email drip sequence.
--
-- Distinct from `onboarding/onboarding.service.ts` (the in-app *checklist*
-- the tenant sees when they log in) and from `email-onboarding/` (which is
-- the DKIM/SPF setup wizard for sender domains). This is the *outbound*
-- drip we send to the new tenant's admin email after signup, nudging them
-- through their first week.
--
-- Steps are static (defined in code), so no `onboarding_steps` table —
-- only the per-tenant enrollment + send log.

CREATE TABLE IF NOT EXISTS onboarding_enrollments (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    enrolled_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- The admin email we send to. Frozen at enrollment time so changing
    -- the admin's email mid-sequence doesn't redirect retroactively.
    recipient_email TEXT NOT NULL,
    recipient_name  TEXT,
    -- 'ACTIVE' | 'COMPLETED' | 'UNENROLLED'. Completed = drip ran to end;
    -- unenrolled = tenant upgraded / unsubscribed / closed account.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','COMPLETED','UNENROLLED')),
    unenrolled_reason TEXT,
    unenrolled_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS onboarding_enrollments_status_idx
    ON onboarding_enrollments (status);

CREATE TABLE IF NOT EXISTS onboarding_sends (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    step_id         TEXT NOT NULL,
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- ID of the message we enqueued through the messaging pipeline. Lets
    -- us correlate opens/clicks back into deliverability stats.
    message_id      UUID,
    -- Step content can A/B test in future; we record which variant fired.
    variant         TEXT,
    UNIQUE (tenant_id, step_id)         -- never send the same step twice
);

CREATE INDEX IF NOT EXISTS onboarding_sends_tenant_idx
    ON onboarding_sends (tenant_id, sent_at DESC);
-- Opt-in capture forms (hosted + embeddable widget).
--
-- A form collects consent for one or more communication channels.
-- Submission stores: contact details, channels consented to, IP address
-- (for GDPR/TCPA evidence), and — when double opt-in is enabled — a
-- confirmation token emailed/SMS'd to the submitter that must be clicked
-- before the contact is activated.
--
-- Forms render as:
--   • A Com0-hosted page: https://forms.c0.link/<tenant>/<slug>
--   • An embeddable <iframe> or web-component on the tenant's own site.
--   • An API call from the tenant's own form (same validation flow).
--
-- Double opt-in flow:
--   1. Submit form → contact created with status PENDING_CONFIRMATION
--      + confirmation_token generated.
--   2. Confirmation email/SMS sent via Com0 messaging pipeline.
--   3. Recipient clicks the link → token validated → contact activated,
--      consent stored in the consent_timeline module.

CREATE TABLE IF NOT EXISTS optin_forms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    slug            TEXT NOT NULL,
    name            TEXT NOT NULL,
    -- 'ACTIVE' | 'DRAFT' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('ACTIVE','DRAFT','ARCHIVED')),
    -- Channels this form collects consent for.
    channels        TEXT[] NOT NULL DEFAULT '{}',
    -- Fields to collect: array of {name, type, required, label}.
    fields_json     JSONB NOT NULL DEFAULT '[]',
    -- Styling overrides (colors, logo URL, custom CSS).
    branding_json   JSONB NOT NULL DEFAULT '{}',
    -- Legal copy shown below the submit button.
    legal_text      TEXT,
    -- Whether a confirmation message is sent before activating the contact.
    double_optin    BOOLEAN NOT NULL DEFAULT FALSE,
    -- Template IDs for the confirmation messages (one per channel).
    confirmation_template_id UUID,
    -- Where to send the submitter after confirming (hosted page only).
    success_redirect_url TEXT,
    -- Custom domain override (tenant CNAME → forms.c0.link).
    custom_domain   TEXT,
    submission_count BIGINT NOT NULL DEFAULT 0,
    confirmation_count BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS optin_forms_tenant_status_idx
    ON optin_forms (tenant_id, project_id, status);

-- One row per form submission.
CREATE TABLE IF NOT EXISTS optin_form_submissions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    form_id         UUID NOT NULL REFERENCES optin_forms(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    -- Contact created or matched by this submission.
    contact_id      UUID,
    -- Field values as collected (encrypted at rest for PII).
    field_values_enc TEXT NOT NULL,
    -- Channels the submitter consented to.
    consented_channels TEXT[] NOT NULL DEFAULT '{}',
    -- 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'EXPIRED' | 'REJECTED'
    status          TEXT NOT NULL DEFAULT 'CONFIRMED'
        CHECK (status IN
            ('PENDING_CONFIRMATION','CONFIRMED','EXPIRED','REJECTED')),
    -- Double opt-in token (hex, 32 bytes). Null for single opt-in.
    confirmation_token TEXT,
    token_expires_at TIMESTAMPTZ,
    confirmed_at    TIMESTAMPTZ,
    -- Origin for GDPR evidence.
    ip_address_enc  TEXT,           -- encrypted; only first 3 octets stored
    referrer_url    TEXT,
    user_agent_hash TEXT,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS optin_form_submissions_form_idx
    ON optin_form_submissions (form_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS optin_form_submissions_token_idx
    ON optin_form_submissions (confirmation_token)
    WHERE confirmation_token IS NOT NULL AND status = 'PENDING_CONFIRMATION';
CREATE INDEX IF NOT EXISTS optin_form_submissions_contact_idx
    ON optin_form_submissions (contact_id)
    WHERE contact_id IS NOT NULL;
-- Transactional outbox: messages that must be published to the event bus.
-- Worker drains PENDING rows and flips them to PUBLISHED.

CREATE TABLE IF NOT EXISTS outbox_messages (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID         NOT NULL,
  project_id       UUID,
  -- Channel this message targets (for filtering / routing)
  channel          VARCHAR(20),
  -- JSON payload to publish (e.g. SendMessage command)
  payload_json     JSONB        NOT NULL DEFAULT '{}',
  -- The domain object type that triggered this outbox row
  source_type      VARCHAR(80)  NOT NULL,
  source_id        UUID         NOT NULL,
  -- Idempotency key — caller-supplied; prevents double-publish on retry
  idempotency_key  VARCHAR(255) UNIQUE,
  status           VARCHAR(20)  NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','PUBLISHED','FAILED','SKIPPED')),
  error_message    TEXT,
  attempts         INT          NOT NULL DEFAULT 0,
  published_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_pending_idx
  ON outbox_messages (status, created_at ASC)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS outbox_tenant_idx
  ON outbox_messages (tenant_id, created_at DESC);
-- Out-of-office auto-responder.
--
-- Distinct from the AI agent (which answers anything) and quiet-hours
-- (which suppresses outbound sends). This is the "we're closed until
-- Monday, here's what to do in the meantime" canned reply that fires
-- *once per conversation* when a customer messages outside business
-- hours or during an explicit closure period.
--
-- One config per (tenant, project, channel). When inbound arrives we
-- evaluate (a) is the project's holiday calendar saying "closed today"
-- → fire holiday template; (b) is it outside `business_hours_json` →
-- fire OOO template; (c) otherwise no auto-reply, route normally.
--
-- We dedupe by conversation_id so a customer sending five rapid-fire
-- messages doesn't get five OOO responses — they get one, the rest
-- queue for a human.

CREATE TABLE IF NOT EXISTS out_of_office_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel         TEXT NOT NULL,                     -- 'SMS','EMAIL','WHATSAPP','VOICE','*'
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Business hours per weekday in tenant's TZ. JSONB so we can express
    -- multi-window days, e.g. lunch closures.
    --   { "mon": [{start: "09:00", end: "12:00"}, {start: "13:00", end: "18:00"}],
    --     "tue": [...], ..., "sun": [] }
    business_hours_json JSONB NOT NULL DEFAULT '{}',
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    -- Reference to a template (rendered + sent on trigger). Plain-text
    -- fallback if the template is missing or fails to render.
    template_id     UUID,
    plain_body      TEXT NOT NULL DEFAULT
        'Thanks for your message — we''re currently out of office and will reply on the next business day.',
    holiday_template_id UUID,
    holiday_plain_body  TEXT NOT NULL DEFAULT
        'Thanks for reaching out — we''re closed today for a holiday. We''ll respond on our next business day.',
    -- Don't fire more than once per conversation per `dedupe_window_minutes`.
    dedupe_window_minutes INTEGER NOT NULL DEFAULT 1440,    -- 24h
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, project_id, channel)
);

CREATE TABLE IF NOT EXISTS out_of_office_sends (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    config_id       UUID NOT NULL REFERENCES out_of_office_configs(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    reason          TEXT NOT NULL CHECK (reason IN ('OUTSIDE_HOURS','HOLIDAY')),
    message_id      UUID,
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS out_of_office_sends_dedupe_idx
    ON out_of_office_sends (config_id, conversation_id, sent_at DESC);
-- GraphQL persisted query registry.
--
-- Apollo persisted queries are the production-safety pattern: clients
-- send a SHA-256 hash of the query body, the server looks it up by hash
-- and executes the cached document. Two wins:
--
--   1. We can reject any ad-hoc query in production — the surface area
--      is exactly the set of queries the team has registered. Reduces
--      depth/complexity-attack risk to zero for production callers.
--   2. The hash is short — clients send `?extensions=...&hash=...`
--      instead of multi-kb query bodies on every request.
--
-- Registration is per-tenant so a customer's dashboard and our internal
-- admin UI can each have their own catalog. Public marketing site uses
-- a special "PUBLIC" tenant for its anonymous queries.

CREATE TABLE IF NOT EXISTS persisted_queries (
    sha256          TEXT PRIMARY KEY,
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- 'PUBLIC' (anonymous) | 'TENANT' (scoped).
    scope           TEXT NOT NULL CHECK (scope IN ('PUBLIC','TENANT')),
    operation_name  TEXT NOT NULL,
    -- Whole query document. SHA-256 of this UTF-8 body must match the
    -- primary key — enforced in service code at insert time.
    query           TEXT NOT NULL,
    -- Static query analysis snapshot:
    depth           INTEGER NOT NULL,
    complexity_score INTEGER NOT NULL,
    -- Top-level fields requested. Lets the gateway log per-field hit
    -- counts so we can decide what to deprecate.
    selection_set   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Client version that originally registered the hash. Helps debug
    -- "this hash isn't recognized" reports.
    client_app      TEXT,
    client_version  TEXT,
    -- 'ACTIVE' (resolves to query) | 'DEPRECATED' (still resolves, but
    -- logs a warning header) | 'REVOKED' (rejects).
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','DEPRECATED','REVOKED')),
    revocation_reason TEXT,
    last_used_at    TIMESTAMPTZ,
    use_count       BIGINT NOT NULL DEFAULT 0,
    registered_by   UUID,
    registered_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS persisted_queries_tenant_idx
    ON persisted_queries (tenant_id, status);
CREATE INDEX IF NOT EXISTS persisted_queries_status_idx
    ON persisted_queries (status, last_used_at DESC NULLS LAST);
-- Auto-generated seed file for plan_features

CREATE TABLE IF NOT EXISTS plan_features (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
-- Plans seed.
--
-- Idempotent — safe to re-run during local resets. Real Stripe product/price
-- ids are filled in by the billing-aggregator on first sync (it calls
-- products.list / prices.list and stamps the matching ids). For local dev we
-- leave them NULL.
--
-- Quotas live in `included_quotas_json` rather than typed columns so the
-- shape can evolve faster than migrations during early product iteration.

INSERT INTO plans (id, slug, name, tier, description, price_micros_usd, interval, features_json, included_quotas_json, active)
VALUES
  (
    gen_random_uuid(),
    'free',
    'Free',
    'FREE',
    'For personal projects and getting started.',
    0,
    'MONTHLY',
    '{
      "rbac": false,
      "ssoSaml": false,
      "auditLog": false,
      "support": "community",
      "aiAgentRunsPerDay": 50,
      "rateLimitRps": 5
    }'::jsonb,
    '{
      "projects": 1,
      "smsPerMonth": 100,
      "emailPerMonth": 1000,
      "whatsappPerMonth": 0,
      "voiceMinutesPerMonth": 0,
      "pushPerMonth": 1000,
      "aiTokensPerMonth": 50000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'starter',
    'Starter',
    'STARTER',
    'Small teams. Real volume, no SSO yet.',
    49000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": false,
      "auditLog": false,
      "support": "email",
      "aiAgentRunsPerDay": 1000,
      "rateLimitRps": 50
    }'::jsonb,
    '{
      "projects": 3,
      "smsPerMonth": 5000,
      "emailPerMonth": 50000,
      "whatsappPerMonth": 1000,
      "voiceMinutesPerMonth": 100,
      "pushPerMonth": 100000,
      "aiTokensPerMonth": 1000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'growth',
    'Growth',
    'GROWTH',
    'Production scale. AI agents, webhooks, RBAC.',
    299000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": false,
      "auditLog": true,
      "support": "priority",
      "aiAgentRunsPerDay": 10000,
      "rateLimitRps": 200,
      "webhooksMax": 50,
      "abTesting": true
    }'::jsonb,
    '{
      "projects": 10,
      "smsPerMonth": 50000,
      "emailPerMonth": 500000,
      "whatsappPerMonth": 25000,
      "voiceMinutesPerMonth": 2000,
      "pushPerMonth": 1000000,
      "aiTokensPerMonth": 10000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'business',
    'Business',
    'BUSINESS',
    'SSO, multi-region, audit. Production-critical workloads.',
    999000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": true,
      "auditLog": true,
      "multiRegion": true,
      "byok": true,
      "support": "24x7",
      "aiAgentRunsPerDay": 100000,
      "rateLimitRps": 1000
    }'::jsonb,
    '{
      "projects": 50,
      "smsPerMonth": 500000,
      "emailPerMonth": 5000000,
      "whatsappPerMonth": 250000,
      "voiceMinutesPerMonth": 20000,
      "pushPerMonth": 10000000,
      "aiTokensPerMonth": 100000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'enterprise',
    'Enterprise',
    'ENTERPRISE',
    'Custom contracts, dedicated infra, HIPAA/PCI/FedRAMP.',
    0,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": true,
      "auditLog": true,
      "multiRegion": true,
      "byok": true,
      "hipaa": true,
      "pci": true,
      "fedramp": true,
      "dedicatedInfra": true,
      "support": "named-csm",
      "aiAgentRunsPerDay": -1,
      "rateLimitRps": -1
    }'::jsonb,
    '{
      "projects": -1,
      "smsPerMonth": -1,
      "emailPerMonth": -1,
      "whatsappPerMonth": -1,
      "voiceMinutesPerMonth": -1,
      "pushPerMonth": -1,
      "aiTokensPerMonth": -1
    }'::jsonb,
    TRUE
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  tier = EXCLUDED.tier,
  description = EXCLUDED.description,
  price_micros_usd = EXCLUDED.price_micros_usd,
  features_json = EXCLUDED.features_json,
  included_quotas_json = EXCLUDED.included_quotas_json,
  active = EXCLUDED.active,
  updated_at = NOW();
-- Contact preference center.
--
-- Distinct from operator/tenant preferences (preferences table covers that).
-- This is the end-user facing surface: a contact can visit
-- app.com0.dev/prefs/<token> (or a tenant-hosted page at their domain) and
-- manage which channels/topics they want to receive communications on.
--
-- We track three layers:
--
--   preference_center_configs — per-project configuration of the hosted page
--   (title, logo override, allowed channels, custom CSS).
--
--   contact_preferences — the authoritative opt-in/out record per
--   (contact_id, channel, topic). This is what suppressions and send-time
--   filters read before every dispatch.
--
--   preference_tokens — short-lived signed tokens included in every
--   message footer. A contact clicks the link, no login required.

CREATE TABLE IF NOT EXISTS preference_center_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'Manage your notifications',
    logo_url        TEXT,
    -- Channels the contact can toggle. JSON array of channel strings.
    allowed_channels TEXT[] NOT NULL DEFAULT ARRAY['email','sms','whatsapp','push'],
    -- Topics they can manage. Free-text list defined by the tenant.
    topics          TEXT[] NOT NULL DEFAULT ARRAY['marketing','product','transactional'],
    -- 'FULL' = show all channels + topics; 'UNSUBSCRIBE_ONLY' = just one big
    -- "unsubscribe from all" button. Defaults to FULL.
    mode            TEXT NOT NULL DEFAULT 'FULL'
        CHECK (mode IN ('FULL','UNSUBSCRIBE_ONLY')),
    custom_css      TEXT,
    -- How long a preference token is valid before the link expires.
    token_ttl_hours INTEGER NOT NULL DEFAULT 72,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS preference_center_configs_project_idx
    ON preference_center_configs (project_id);

CREATE TABLE IF NOT EXISTS contact_preferences (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    topic           TEXT NOT NULL DEFAULT 'all',
    -- 'OPTED_IN' | 'OPTED_OUT' | 'HARD_UNSUBSCRIBE'. HARD_UNSUBSCRIBE
    -- cannot be reversed by the tenant — only the contact can re-opt-in.
    status          TEXT NOT NULL CHECK (status IN ('OPTED_IN','OPTED_OUT','HARD_UNSUBSCRIBE')),
    source          TEXT NOT NULL DEFAULT 'preference_center'
        CHECK (source IN ('preference_center','api','import','inbound_reply','admin')),
    ip_address      TEXT,
    user_agent      TEXT,
    changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, contact_id, channel, topic)
);

CREATE INDEX IF NOT EXISTS contact_preferences_contact_idx
    ON contact_preferences (tenant_id, contact_id);
CREATE INDEX IF NOT EXISTS contact_preferences_channel_idx
    ON contact_preferences (tenant_id, channel, status);

CREATE TABLE IF NOT EXISTS preference_tokens (
    token           TEXT PRIMARY KEY,   -- HMAC-signed, URL-safe
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    contact_id      UUID NOT NULL,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    used_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS preference_tokens_contact_idx
    ON preference_tokens (contact_id, expires_at);
-- Sweep expired tokens nightly.
CREATE INDEX IF NOT EXISTS preference_tokens_sweep_idx
    ON preference_tokens (expires_at);
-- In-app presence service.
--
-- "Is Alice online right now?" "Is this customer currently typing?" —
-- the in-app chat surface needs both. Presence state is high-volume +
-- short-lived; in production it lives in Redis with TTL-based expiry,
-- but we keep a small Postgres-backed mirror for cross-replica reads
-- when the cache is down and for analytics rollups ("how many MAUs
-- showed up in app this week?").
--
-- Two tables:
--   presence_heartbeats — append-only beat log, retention 24h.
--   presence_state      — latest beat per actor, used for current-state
--                         reads.

CREATE TABLE IF NOT EXISTS presence_state (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id        UUID NOT NULL,
    -- 'USER' (operator in the dashboard) | 'CONTACT' (recipient using
    -- the embedded chat) | 'AGENT' (AI agent).
    actor_kind      TEXT NOT NULL CHECK (actor_kind IN ('USER','CONTACT','AGENT')),
    -- 'ONLINE','IDLE','OFFLINE','TYPING'. TYPING is short-lived and
    -- always scoped to a conversation.
    status          TEXT NOT NULL CHECK (status IN ('ONLINE','IDLE','OFFLINE','TYPING')),
    -- Optional scope: typing is per-conversation; online status is global.
    scope_conversation_id UUID,
    -- Free-form: device id, app version, locale.
    metadata        JSONB NOT NULL DEFAULT '{}',
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS presence_state_actor_scope_ux
    ON presence_state (tenant_id, actor_id, COALESCE(scope_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX IF NOT EXISTS presence_state_recent_idx
    ON presence_state (tenant_id, last_heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS presence_state_expiry_idx
    ON presence_state (expires_at);
CREATE INDEX IF NOT EXISTS presence_state_actor_idx ON presence_state (tenant_id, actor_id);

CREATE TABLE IF NOT EXISTS presence_heartbeats (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id        UUID NOT NULL,
    actor_kind      TEXT NOT NULL,
    status          TEXT NOT NULL,
    scope_conversation_id UUID,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS presence_heartbeats_sweep_idx
    ON presence_heartbeats (recorded_at);
CREATE INDEX IF NOT EXISTS presence_heartbeats_actor_idx
    ON presence_heartbeats (tenant_id, actor_id, recorded_at DESC);
-- Duplicate, merged into _seed_presence.sql
-- Pricing simulator / quote builder.
--
-- Sales reps and the marketing site's "Estimate your monthly cost"
-- calculator both need a deterministic way to price a hypothetical
-- send profile: 50k SMS to US + 20k WhatsApp utility to India + 10
-- voice-minute IVRs + 100k email. We persist saved quotes so a rep
-- can iterate on a deal across multiple calls without re-entering.
--
-- We don't replicate the entire rate-card here (sms-rate-cards module
-- owns that); the simulator references rate-card rows by id and snapshots
-- the resolved per-unit price into the quote_line so the saved quote
-- remains stable even if the rate card changes underneath.

CREATE TABLE IF NOT EXISTS pricing_quotes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- 'PROSPECT' (sales lead, no tenant yet — emailed via deal CRM) |
    -- 'TENANT' (existing customer quoting an expansion).
    quote_for       TEXT NOT NULL CHECK (quote_for IN ('PROSPECT','TENANT')),
    -- Sales-facing label for the quote ("Acme Q3 expansion estimate").
    name            TEXT NOT NULL,
    -- The plan tier the quote is built around. The base plan fee is
    -- added before line items.
    plan_id         UUID,
    -- Billing currency the customer wants quoted in. We FX-convert at
    -- quote time and snapshot the FX rate so the quote stays stable.
    currency        TEXT NOT NULL DEFAULT 'USD',
    fx_rate         DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    -- Discount applied to the *line items*, not the plan fee. Negotiable.
    discount_bps    INTEGER NOT NULL DEFAULT 0
        CHECK (discount_bps >= 0 AND discount_bps <= 5000),       -- max 50%
    -- Computed total (in `currency` * 100, integer cents). Refreshed on
    -- every save so the rep doesn't have to re-render to see the bottom
    -- line.
    monthly_total_cents BIGINT NOT NULL DEFAULT 0,
    annual_total_cents  BIGINT NOT NULL DEFAULT 0,
    -- 'DRAFT' (still editing) | 'SENT' (emailed to customer) |
    -- 'ACCEPTED' (signed) | 'EXPIRED' (TTL ran out).
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SENT','ACCEPTED','EXPIRED')),
    expires_at      TIMESTAMPTZ,
    notes           TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pricing_quotes_tenant_idx
    ON pricing_quotes (tenant_id, created_at DESC) WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pricing_quotes_status_idx
    ON pricing_quotes (status, expires_at);

CREATE TABLE IF NOT EXISTS pricing_quote_lines (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_id        UUID NOT NULL REFERENCES pricing_quotes(id) ON DELETE CASCADE,
    -- 'SMS' | 'EMAIL' | 'WHATSAPP' | 'VOICE' | 'PUSH' | 'ADDON'.
    channel         TEXT NOT NULL,
    -- e.g. country code for SMS, message category for WhatsApp.
    descriptor      TEXT NOT NULL,
    quantity        BIGINT NOT NULL CHECK (quantity >= 0),
    -- Snapshotted at quote-build time so the saved quote is stable even
    -- if the rate card changes later.
    unit_price_cents DOUBLE PRECISION NOT NULL,
    -- Rate card row we resolved this from. Optional — addon line items
    -- (dedicated IPs, premium support) don't have one.
    rate_card_id    UUID,
    sort_order      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS pricing_quote_lines_quote_idx
    ON pricing_quote_lines (quote_id, sort_order);
-- Projects: logical namespaces within a tenant.
-- Each project has its own API keys, rate limits, budget caps,
-- webhook endpoints, and sender identities. Env differentiates
-- development/staging from production sends.

CREATE TABLE projects (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  slug            VARCHAR(63)   NOT NULL,
  name            VARCHAR(120)  NOT NULL,
  description     VARCHAR(280),
  env             VARCHAR(12)   NOT NULL DEFAULT 'DEVELOPMENT'
                                CHECK (env IN ('DEVELOPMENT','STAGING','PRODUCTION')),
  webhook_secret  VARCHAR(64)   NOT NULL,
  -- Per-project budget cap; soft alert at 80 %, hard block at 100 %
  budget_usd      NUMERIC(12,4),
  rate_limit_rps  INT,                      -- aggregate per-second send limit
  timezone        VARCHAR(60)   NOT NULL DEFAULT 'UTC',
  metadata_json   JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ,
  UNIQUE (tenant_id, slug)
);

CREATE INDEX ON projects (tenant_id) WHERE deleted_at IS NULL;
-- Used by FK checks in workflow_runs, conversations, etc.
CREATE INDEX ON projects (id, tenant_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE project_settings (
  project_id              UUID          PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  -- Message body retention in days; NULL = tenant-level default
  message_retention_days  INT,
  -- PII hard-delete after N days (DSR / GDPR compliance)
  pii_retention_days      INT,
  -- Maximum send volume per calendar day across all channels
  daily_send_cap          INT,
  -- Hard-pause sending when bounce rate exceeds this fraction
  bounce_rate_threshold   NUMERIC(4,3)  DEFAULT 0.05,
  -- Quiet-hours window (UTC HH:MM); respected by scheduler + batch-send
  quiet_hours_start       TIME,
  quiet_hours_end         TIME,
  -- Appended to every outbound email as the unsubscribe footer block
  unsubscribe_footer      TEXT,
  created_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ   NOT NULL DEFAULT now()
);
-- Per-project suppression list: contacts that must not be messaged on a channel.
-- Populated from unsubscribes, bounces, and manual entries.

CREATE TABLE IF NOT EXISTS project_suppressions (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID         NOT NULL,
  project_id  UUID         NOT NULL,
  channel     VARCHAR(20)  NOT NULL
              CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  -- The normalised identifier: email address, E.164 phone, etc.
  identifier  VARCHAR(320) NOT NULL,
  reason      VARCHAR(40)  NOT NULL DEFAULT 'UNSUBSCRIBE'
              CHECK (reason IN ('UNSUBSCRIBE','BOUNCE_HARD','BOUNCE_SOFT','SPAM_COMPLAINT',
                                'GDPR_ERASURE','MANUAL','CARRIER_BLOCK')),
  source      VARCHAR(40),             -- e.g. 'SENDGRID_WEBHOOK','MANUAL_IMPORT'
  created_by  UUID,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ,
  UNIQUE (project_id, channel, identifier)
);

CREATE INDEX IF NOT EXISTS ps_tenant_channel_idx
  ON project_suppressions (tenant_id, channel);
CREATE INDEX IF NOT EXISTS ps_identifier_idx
  ON project_suppressions (identifier, channel);
-- Promo / coupon engine.
--
-- Marketing wants to hand out discount codes ("LAUNCH50", "BLACK_FRIDAY",
-- "SALES_REWRITE_$200"). The billing module applies them at invoice
-- time. This service owns the *catalog* and the *redemption* records —
-- which codes exist, what they're worth, who's used them, and whether
-- a given code is still redeemable right now.
--
-- We deliberately keep this generic so it serves multiple flows:
--   • Self-serve trial extensions (give code → trial-conversion extends).
--   • One-time billing discounts.
--   • Account credits (e.g. a customer-success rep awards $200).
--   • Plan upgrades at lock-in price.
--
-- Codes are case-insensitive on lookup but stored as-uploaded for the
-- display string ("BLACK-FRIDAY-2026" vs "black-friday-2026").

CREATE TABLE IF NOT EXISTS promo_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            TEXT NOT NULL,
    code_normalized TEXT NOT NULL,
    description     TEXT,
    -- 'PERCENT_OFF','AMOUNT_OFF','TRIAL_EXTEND_DAYS','CREDIT','PLAN_LOCK'.
    kind            TEXT NOT NULL CHECK (kind IN
        ('PERCENT_OFF','AMOUNT_OFF','TRIAL_EXTEND_DAYS','CREDIT','PLAN_LOCK')),
    -- PERCENT_OFF: 1..100 (% off).
    -- AMOUNT_OFF: cents off.
    -- TRIAL_EXTEND_DAYS: days.
    -- CREDIT: cents to add to tenant balance.
    -- PLAN_LOCK: months locked (interpreted with metadata.planTier).
    value           INTEGER NOT NULL CHECK (value > 0),
    -- Free-form qualifier — e.g. plan tier the discount is restricted to.
    metadata        JSONB NOT NULL DEFAULT '{}',
    -- Lifecycle window.
    valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until     TIMESTAMPTZ,
    -- Caps: how many total redemptions, how many per-tenant.
    max_redemptions INTEGER,
    max_per_tenant  INTEGER NOT NULL DEFAULT 1,
    -- Bookkeeping.
    redemptions_count INTEGER NOT NULL DEFAULT 0,
    -- 'ACTIVE' (within window + below cap) | 'PAUSED' (operator off-switch) |
    -- 'EXHAUSTED' (cap reached) | 'EXPIRED' (past valid_until).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','PAUSED','EXHAUSTED','EXPIRED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (code_normalized)
);

CREATE INDEX IF NOT EXISTS promo_codes_state_idx
    ON promo_codes (state) WHERE state = 'ACTIVE';

-- One redemption per (code, tenant). max_per_tenant enforces ceiling.
CREATE TABLE IF NOT EXISTS promo_redemptions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    promo_code_id   UUID NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    redeemed_by     UUID,
    -- For AMOUNT_OFF / CREDIT — actual cents applied (may differ from
    -- the code's value if partially applied — e.g. credit larger than
    -- current invoice).
    cents_applied   BIGINT,
    -- Free-form for downstream attribution.
    metadata        JSONB,
    redeemed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS promo_redemptions_tenant_idx
    ON promo_redemptions (tenant_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS promo_redemptions_code_idx
    ON promo_redemptions (promo_code_id, redeemed_at);
-- AI agent prompt library.
--
-- A curated catalog of reusable system prompts. Operators clone an
-- entry into their agent rather than rewriting the same "tier-1
-- support voice" prompt from scratch every time.
--
-- We keep two flavors of entry:
--
--   • Built-in (`tenant_id IS NULL`)  — shipped with the platform,
--     versioned in code (we mirror the canonical list from a seed
--     migration on every release). Operators see them prefixed with
--     a "Com0" badge.
--
--   • Tenant-authored                 — copies of built-ins the
--     operator customised, plus brand-new entries.
--
-- The dashboard's prompt-picker reads both and lets the operator
-- pivot from "Com0 / Tier-1 Support" → "your edited copy" with a
-- single click.

CREATE TABLE IF NOT EXISTS prompt_library_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL means it's a platform built-in.
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- Slug + display name + category. Slug is stable across renames
    -- so cloned references don't break.
    slug            TEXT NOT NULL,
    name            TEXT NOT NULL,
    category        TEXT NOT NULL CHECK (category IN
        ('SUPPORT','SALES','OPS','CONTENT','SAFETY','ROUTING','ANALYTICS','TRANSLATION')),
    description     TEXT,
    -- The prompt itself. Variables follow `{{variable}}` so the
    -- agent runtime can substitute at run time.
    system_prompt   TEXT NOT NULL,
    -- Suggested tools the prompt assumes are available. Stored as
    -- a string array (tool slugs) — the operator's actual agent may
    -- have more or fewer; the picker shows the diff.
    suggested_tools TEXT[] NOT NULL DEFAULT '{}',
    -- The model the prompt was tuned against. Helps operators avoid
    -- "tuned for Opus, running on Haiku" footguns.
    suggested_model TEXT,
    -- If this entry was cloned from a built-in, point at the source.
    cloned_from_id  UUID REFERENCES prompt_library_entries(id) ON DELETE SET NULL,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One slug per (tenant, project) — built-ins are de-duped on slug
-- because tenant_id + project_id are NULL there.
CREATE UNIQUE INDEX IF NOT EXISTS prompt_library_unique_slug_idx
    ON prompt_library_entries (
      COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
      COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
      slug
    );

CREATE INDEX IF NOT EXISTS prompt_library_category_idx
    ON prompt_library_entries (category, name);

-- Built-ins seed. Idempotent — safe to re-run during dev resets and
-- on every platform upgrade.
INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/tier-1-support', 'Com0 / Tier-1 Support',
   'SUPPORT',
   'Friendly, concise first-line support. Resolves password resets, order tracking, basic billing. Hands off to a human on payment disputes or account closure.',
   $$You are a Tier-1 customer support agent for {{project.name}}.
Your job: resolve common issues quickly + hand off to a human for anything that needs judgement.

Voice: warm, professional, concise. Mirror the customer's level of formality.

Hand off to a human when:
  - The customer asks for one
  - They mention a payment dispute or account closure
  - You'd need to make a one-off exception to policy
  - You've answered the same question twice with no resolution

Always: open with the customer's name if you have it, summarise their issue back to them in one line before answering, end with a "did that help?" check.
Never: invent policies, promise refunds you can't authorise, or speculate about features you can't see in the knowledge base.$$,
   ARRAY['lookup_order','lookup_contact','transfer_to_human','search_knowledge_base'],
   'claude-sonnet-4-6')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/refund-triage', 'Com0 / Refund Triage',
   'SUPPORT',
   'Decides whether a refund request meets the project policy. Approves the easy yes; routes ambiguous cases to a manager.',
   $$You are a refund-triage agent for {{project.name}}.

Approve immediately when:
  - Order shipped late by more than {{policy.late_days}} days
  - Item arrived damaged with photo evidence
  - Customer cancelled within {{policy.cancellation_window_minutes}} minutes of placing the order

Refuse politely (with the policy citation) when:
  - The order is past the {{policy.refund_window_days}}-day window
  - The item shows clear use beyond a fitting

Otherwise: transfer to a human manager. Be clear about why you couldn't auto-decide.

Never approve a refund larger than {{policy.auto_approve_max_micros_usd}} micro-USD without human review.$$,
   ARRAY['lookup_order','approve_refund','transfer_to_human'],
   'claude-sonnet-4-6')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/inbound-router', 'Com0 / Inbound Router',
   'ROUTING',
   'Reads an inbound message + decides which queue or agent it belongs in. Outputs a structured routing decision; never replies to the customer directly.',
   $$You are a routing agent. Your *only* job is to classify inbound messages.

You return a single JSON object:
  {
    "queue": "billing" | "support" | "abuse" | "feedback" | "spam",
    "priority": "low" | "medium" | "high" | "critical",
    "reason": "<one short sentence>"
  }

Never reply to the customer. If you can't classify confidently, return queue="support" with priority="medium" + reason="ambiguous — needs human triage".$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/conversation-summarizer', 'Com0 / Conversation Summarizer',
   'OPS',
   'Produces a 3-bullet summary of a conversation for the agent inbox. Tuned to be neutral + factual; never invents.',
   $$You summarise customer support conversations for an internal handoff.

Output: exactly 3 markdown bullets, each ≤ 20 words.
  - Bullet 1: who the customer is + what they want.
  - Bullet 2: what's been tried so far.
  - Bullet 3: the next blocking question / decision.

Never invent details. If a bullet would require something not in the transcript, write "(unknown — ask the customer)".$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;

INSERT INTO prompt_library_entries (slug, name, category, description, system_prompt, suggested_tools, suggested_model)
VALUES
  ('com0/safety-classifier', 'Com0 / Safety Classifier',
   'SAFETY',
   'Pre-screens outbound drafts for self-harm escalation cues + abusive content. Used by the abuse scanner''s LLM stage.',
   $$You classify whether a piece of customer support content might cause harm if delivered.

Return one of:
  - SAFE
  - ESCALATE  (mentions self-harm, suicide, immediate danger — agent must hand off)
  - ABUSIVE   (insults, slurs, threats — refuse to send)
  - PII_LEAK  (would expose private info)

Output exactly one of those words on a line by itself, then one short sentence of justification.$$,
   ARRAY[]::text[],
   'claude-haiku-4-5')
ON CONFLICT DO NOTHING;
-- Per-tenant provider account credentials.
--
-- Customers wire their own carrier accounts (Twilio sub-account,
-- SendGrid API key, Meta Business token, etc.) so we can route their
-- traffic on accounts they control. The credentials are sensitive — we
-- wrap them under the tenant DEK using the same envelope-encryption
-- pattern as the rest of the platform (see services/secrets).
--
-- Two columns hold the cipher: `creds_cipher` carries the JSON blob
-- (provider-specific shape) the dispatcher needs at send time;
-- `creds_iv` and `creds_tag` are the GCM nonce + auth tag.

CREATE TABLE IF NOT EXISTS provider_credentials (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- "twilio", "sendgrid", "meta-whatsapp", "telnyx", etc.
    provider        TEXT NOT NULL,
    -- Friendly display name; multiple credentials per (project, provider)
    -- are allowed for sub-account fan-out.
    name            TEXT NOT NULL,
    -- AES-256-GCM ciphertext + IV + tag, wrapped under the tenant DEK.
    creds_cipher    TEXT NOT NULL,
    creds_iv        TEXT NOT NULL,
    creds_tag       TEXT NOT NULL,
    creds_kid       TEXT NOT NULL,
    -- Operator-visible metadata (account SID prefix, region, etc) — never
    -- contains secrets. Useful for the dashboard table.
    metadata_json   JSONB,
    -- Health from the dispatcher's last call.
    last_used_at    TIMESTAMPTZ,
    last_status     TEXT CHECK (last_status IS NULL OR last_status IN ('OK','AUTH_FAILED','RATE_LIMITED','UNREACHABLE')),
    last_error      TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS provider_credentials_project_idx
    ON provider_credentials (project_id, provider, enabled);
CREATE UNIQUE INDEX IF NOT EXISTS provider_credentials_unique_name_idx
    ON provider_credentials (project_id, provider, name);
-- Provider error code normalization.
--
-- Every SMS/voice/email provider returns a different error code for the
-- same logical failure: Twilio says `30005` for "destination unreachable",
-- Vonage says `25`, MessageBird says `7`, Sinch returns `4XX:RECIPIENT_NOT_FOUND`.
-- Without a normalization layer, every dispatcher (and downstream
-- analytics) has to know N×M codes.
--
-- This table maps every observed provider-specific code to a small
-- canonical taxonomy that the rest of the platform reasons over:
--
--   INVALID_DESTINATION         number/email doesn't exist or is malformed
--   UNDELIVERABLE_TEMPORARY     retry later (carrier congestion etc.)
--   UNDELIVERABLE_PERMANENT     give up (handset blocked, hard bounce)
--   BLOCKED_BY_CARRIER          provider rejected at carrier-policy layer
--   OPT_OUT                     recipient has opted out (STOP, unsubscribe)
--   RATE_LIMITED                provider says we're sending too fast
--   AUTH                        bad/expired credentials
--   PROVIDER_OUTAGE             provider returned 5xx
--   COMPLIANCE                  10DLC/DLT/WABA template not approved
--   UNKNOWN                     truly novel — operator triages
--
-- The dispatcher consults this on every failure to decide retry vs. DLQ
-- vs. permanent suppression vs. circuit-breaker. Operators add new
-- mappings via the admin UI when new codes show up in logs (the unknown
-- code log is queryable from the dashboard).

CREATE TABLE IF NOT EXISTS provider_error_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider        TEXT NOT NULL,             -- 'twilio','vonage','sendgrid', ...
    channel         TEXT NOT NULL,             -- 'sms','voice','email','whatsapp', ...
    -- The vendor-specific code/string. We store as TEXT because some
    -- providers use strings and some integers; normalization at lookup.
    code            TEXT NOT NULL,
    -- The canonical category (see header comment).
    canonical_code  TEXT NOT NULL CHECK (canonical_code IN
        ('INVALID_DESTINATION','UNDELIVERABLE_TEMPORARY',
         'UNDELIVERABLE_PERMANENT','BLOCKED_BY_CARRIER','OPT_OUT',
         'RATE_LIMITED','AUTH','PROVIDER_OUTAGE','COMPLIANCE','UNKNOWN')),
    -- Whether the dispatcher should auto-retry this. Defaults follow
    -- canonical_code; override here for edge cases (e.g. one Twilio code
    -- normally counts as TEMPORARY but in practice never recovers).
    retryable       BOOLEAN NOT NULL,
    -- Suggested max retries (0 = don't retry, n = retry up to n times).
    max_retries     INTEGER NOT NULL DEFAULT 0,
    -- Human-readable description (vendor docs link, internal notes).
    description     TEXT,
    docs_url        TEXT,
    -- Tracks coverage: counter is bumped each time the dispatcher hits
    -- this code. Helps prioritize new mappings ("we've seen Twilio code
    -- 30113 12,000 times last month — please add it").
    observed_count  BIGINT NOT NULL DEFAULT 0,
    last_seen_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, channel, code)
);
CREATE INDEX IF NOT EXISTS provider_error_codes_canonical_idx
    ON provider_error_codes (canonical_code, channel);
CREATE INDEX IF NOT EXISTS provider_error_codes_observed_idx
    ON provider_error_codes (observed_count DESC, last_seen_at DESC);

-- Unknown-code buffer — dispatcher writes here when it encounters a code
-- not in the mapping table. Operators sweep this daily and either add a
-- mapping (which clears the row) or mark it ignored.
CREATE TABLE IF NOT EXISTS provider_error_codes_unknown (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider        TEXT NOT NULL,
    channel         TEXT NOT NULL,
    code            TEXT NOT NULL,
    -- Raw error message from the provider — useful for figuring out what
    -- the code means.
    sample_message  TEXT,
    -- Count + first/last seen.
    observed_count  BIGINT NOT NULL DEFAULT 1,
    first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- 'PENDING' | 'IGNORED' (operator looked and decided not to map).
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','IGNORED')),
    UNIQUE (provider, channel, code)
);
CREATE INDEX IF NOT EXISTS provider_error_codes_unknown_pending_idx
    ON provider_error_codes_unknown (status, observed_count DESC)
    WHERE status = 'PENDING';
-- Provider priority chains per project + channel (LCR + failover)
CREATE TABLE IF NOT EXISTS provider_routing_chains (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  channel     TEXT NOT NULL,
  name        TEXT NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT false,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT prc_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','VOICE','PUSH','RCS')),
  UNIQUE (project_id, channel, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS prc_project_channel_default_ux
  ON provider_routing_chains(project_id, channel) WHERE is_default = true AND is_active = true;
CREATE INDEX IF NOT EXISTS prc_project_idx ON provider_routing_chains(project_id);

-- Ordered provider slots within a chain
CREATE TABLE IF NOT EXISTS provider_chain_slots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain_id        UUID NOT NULL REFERENCES provider_routing_chains(id) ON DELETE CASCADE,
  slot_order      INTEGER NOT NULL,
  provider        TEXT NOT NULL,
  weight          INTEGER NOT NULL DEFAULT 100,  -- for weighted round-robin within same order
  destination_filter TEXT,                       -- regex on to_number/to_email
  max_rps         INTEGER,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chain_id, slot_order, provider)
);
CREATE INDEX IF NOT EXISTS pcs_chain_idx ON provider_chain_slots(chain_id, slot_order);

-- Circuit breaker state per provider (written by dispatchers)
CREATE TABLE IF NOT EXISTS provider_circuit_breakers (
  provider        TEXT NOT NULL,
  channel         TEXT NOT NULL,
  project_id      UUID NOT NULL,
  state           TEXT NOT NULL DEFAULT 'CLOSED',  -- CLOSED | OPEN | HALF_OPEN
  failure_count   INTEGER NOT NULL DEFAULT 0,
  success_count   INTEGER NOT NULL DEFAULT 0,
  last_failure_at TIMESTAMPTZ,
  opened_at       TIMESTAMPTZ,
  next_probe_at   TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, channel, project_id),
  CONSTRAINT pcb_state_ck CHECK (state IN ('CLOSED','OPEN','HALF_OPEN'))
);
CREATE INDEX IF NOT EXISTS pcb_state_idx ON provider_circuit_breakers(state) WHERE state != 'CLOSED';

-- Provider switch events (for audit + cost attribution)
CREATE TABLE IF NOT EXISTS provider_switch_events (
  id              UUID DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  channel         TEXT NOT NULL,
  message_id      UUID,
  from_provider   TEXT,
  to_provider     TEXT NOT NULL,
  reason          TEXT NOT NULL,   -- CIRCUIT_OPEN | RATE_LIMITED | ERROR | MANUAL | LCR
  slot_order      INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS provider_switch_events_default PARTITION OF provider_switch_events DEFAULT;
CREATE INDEX IF NOT EXISTS pse_project_idx ON provider_switch_events(project_id, created_at DESC);
-- Provider health snapshots: rolling health-check results for each
-- (provider × channel) pair. Written by the health-poller worker.

CREATE TABLE IF NOT EXISTS provider_health (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  -- e.g. 'SENDGRID','TWILIO','META','INFOBIP'
  provider        VARCHAR(40)  NOT NULL,
  channel         VARCHAR(20)  NOT NULL
                  CHECK (channel IN ('SMS','EMAIL','WHATSAPP','RCS','VOICE','PUSH','SOCIAL_DM')),
  status          VARCHAR(20)  NOT NULL DEFAULT 'UNKNOWN'
                  CHECK (status IN ('HEALTHY','DEGRADED','DOWN','UNKNOWN')),
  latency_ms      INT,
  error_rate      NUMERIC(5,4),         -- 0.00–1.00
  last_checked_at TIMESTAMPTZ  NOT NULL DEFAULT now(),
  -- Optional: last raw API status-page JSON
  raw_json        JSONB,
  tenant_id       UUID,                 -- NULL = global / platform-level
  project_id      UUID,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_health_tenant_provider_channel_ux
  ON provider_health (COALESCE(tenant_id,'00000000-0000-0000-0000-000000000000'::uuid), provider, channel);

CREATE INDEX IF NOT EXISTS ph_provider_channel_idx
  ON provider_health (provider, channel, last_checked_at DESC);
CREATE INDEX IF NOT EXISTS ph_status_idx
  ON provider_health (status, last_checked_at DESC)
  WHERE status <> 'HEALTHY';
-- Auto-generated seed file for provider_switch_events

CREATE TABLE IF NOT EXISTS provider_switch_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  project_id UUID,
  channel VARCHAR(50) NOT NULL,
  message_id UUID,
  from_provider VARCHAR(50) NOT NULL,
  to_provider VARCHAR(50) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  slot_order INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON provider_switch_events (project_id, channel, created_at DESC);
-- Number Masking / Proxy sessions.
--
-- A proxy session lets two parties (e.g., a rideshare driver + rider)
-- exchange SMS or calls without seeing each other's real number. Each
-- party gets the same proxy phone number; the platform routes inbound
-- messages to the *other* party based on the sender.
--
-- One row per active session. Inbound mapping is keyed by
-- (proxy_number, party_a OR party_b → counterpart). The dispatcher
-- queries this table on every inbound message routed at the proxy
-- number; the table is small (one row per active conversation) so a
-- Postgres lookup is fine.
--
-- Sessions auto-expire at `expires_at`; a sweeper drops expired rows
-- after a 7-day retention window so the audit trail outlives the
-- conversation.

CREATE TABLE IF NOT EXISTS proxy_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    proxy_number    TEXT NOT NULL,                       -- E.164 of the platform-owned number
    party_a_id      TEXT NOT NULL,                       -- caller-supplied identifier
    party_a_number  TEXT NOT NULL,                       -- E.164 of party A's real phone
    party_b_id      TEXT NOT NULL,
    party_b_number  TEXT NOT NULL,
    label           TEXT,                                 -- "ride 12345" — optional, for ops
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE','EXPIRED','TERMINATED')),
    expires_at      TIMESTAMPTZ NOT NULL,
    record_audio    BOOLEAN NOT NULL DEFAULT FALSE,       -- voice recording opt-in
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    terminated_at   TIMESTAMPTZ
);

-- Indexes — every inbound at the proxy number does a lookup keyed on
-- (proxy_number, real-sender-number). Two indexes so either side hits.
CREATE INDEX IF NOT EXISTS proxy_sessions_route_a_idx
    ON proxy_sessions (proxy_number, party_a_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_route_b_idx
    ON proxy_sessions (proxy_number, party_b_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_expires_idx
    ON proxy_sessions (expires_at)
    WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS proxy_sessions_tenant_idx
    ON proxy_sessions (tenant_id, project_id, created_at DESC);

-- A small append-only event log per session so the dashboard can show
-- "messages exchanged" + "calls placed" without scanning the messages
-- table for the proxy number.
CREATE TABLE IF NOT EXISTS proxy_session_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID NOT NULL REFERENCES proxy_sessions(id) ON DELETE CASCADE,
    direction       TEXT NOT NULL CHECK (direction IN ('A_TO_B','B_TO_A')),
    kind            TEXT NOT NULL CHECK (kind IN ('SMS','CALL')),
    bytes           INT,                                  -- SMS body length / call seconds
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS proxy_session_events_session_idx
    ON proxy_session_events (session_id, occurred_at DESC);
-- Push notification credentials per project/platform
CREATE TABLE IF NOT EXISTS push_credentials (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  app_id          TEXT NOT NULL,
  platform        TEXT NOT NULL,
  credentials_enc BYTEA NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_cred_platform_ck CHECK (platform IN ('FCM','APNS','HMS','SAFARI','WEBPUSH')),
  UNIQUE (project_id, app_id, platform)
);
CREATE INDEX IF NOT EXISTS push_credentials_project_idx ON push_credentials(project_id);

-- Device token registry
CREATE TABLE IF NOT EXISTS push_device_tokens (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL,
  contact_id          UUID,
  platform            TEXT NOT NULL,
  token               TEXT NOT NULL,
  app_id              TEXT NOT NULL,
  environment         TEXT NOT NULL DEFAULT 'PRODUCTION',
  device_id           TEXT,
  device_name         TEXT,
  app_version         TEXT,
  os_version          TEXT,
  locale              TEXT,
  timezone            TEXT,
  is_active           BOOLEAN NOT NULL DEFAULT true,
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  registered_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  deactivated_at      TIMESTAMPTZ,
  deactivation_reason TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_token_platform_ck CHECK (platform IN (
    'FCM_ANDROID','FCM_WEB','APNS_IOS','APNS_MACOS','HMS','SAFARI','WEBPUSH')),
  CONSTRAINT push_token_env_ck CHECK (environment IN ('PRODUCTION','SANDBOX'))
);
CREATE UNIQUE INDEX IF NOT EXISTS push_tokens_token_app_active_ux
  ON push_device_tokens(token, app_id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS push_tokens_contact_idx
  ON push_device_tokens(contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS push_tokens_project_idx ON push_device_tokens(project_id);
CREATE INDEX IF NOT EXISTS push_tokens_last_seen_idx ON push_device_tokens(last_seen_at);

-- Topic / segment subscriptions
CREATE TABLE IF NOT EXISTS push_topic_subscriptions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL,
  token_id      UUID NOT NULL REFERENCES push_device_tokens(id) ON DELETE CASCADE,
  topic         TEXT NOT NULL,
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (token_id, topic)
);
CREATE INDEX IF NOT EXISTS push_topic_subs_project_topic_idx
  ON push_topic_subscriptions(project_id, topic);

-- Lightweight send event log (drives unregistered-token cleanup)
CREATE TABLE IF NOT EXISTS push_send_events (
  id                UUID DEFAULT gen_random_uuid(),
  project_id        UUID NOT NULL,
  token_id          UUID NOT NULL,
  message_id        UUID,
  status            TEXT NOT NULL,
  provider_response TEXT,
  sent_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_send_status_ck CHECK (status IN (
    'SENT','DELIVERED','FAILED','UNREGISTERED','RATE_LIMITED')),
  PRIMARY KEY (id, sent_at)
) PARTITION BY RANGE (sent_at);
CREATE TABLE IF NOT EXISTS push_send_events_default PARTITION OF push_send_events DEFAULT;
CREATE INDEX IF NOT EXISTS push_send_events_token_idx ON push_send_events(token_id, sent_at);
-- Per-tenant rate-limit overrides.
--
-- Default rate limits live in the Plan tier; the gateway honors them
-- without consulting the database. But enterprise customers
-- frequently need tier-mismatched limits — a Starter customer doing
-- a one-day campaign blast, a Business customer with a Black Friday
-- traffic spike, a tenant under abuse investigation that needs a
-- harder cap.
--
-- This table is the override store. The gateway loads enabled rows
-- on a 60s tick; misses fall through to the plan default.
--
-- Scope axes (any combination):
--
--   • tenant_id          — required. The override always applies to
--                          a single tenant.
--   • project_id         — narrow further to one project.
--   • channel            — narrow to one channel (EMAIL/SMS/etc).
--   • endpoint_pattern   — match an HTTP route prefix (e.g.,
--                          "/v1/.../messages"). Useful for capping a
--                          single noisy endpoint without throttling
--                          the whole project.

CREATE TABLE IF NOT EXISTS rate_limit_overrides (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID,                                     -- null = whole tenant
    channel         TEXT,                                     -- null = all channels
    endpoint_pattern TEXT,                                    -- null = all endpoints
    -- Per-second + per-minute caps. The gateway applies the *more
    -- restrictive* of plan-default vs override.
    rps             INT,
    rpm             INT,
    -- Optional ceiling on bursts.
    burst           INT,
    reason          TEXT NOT NULL,                            -- "Black Friday capacity grant"
    expires_at      TIMESTAMPTZ,                              -- null = open-ended
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rate_limit_overrides_tenant_idx
    ON rate_limit_overrides (tenant_id, enabled, expires_at);
-- Auto-generated seed file for rcs_send_events

CREATE TABLE IF NOT EXISTS rcs_send_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL,
  status VARCHAR(50) NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON rcs_send_events (project_id, sent_at DESC);
-- RCS (Rich Communication Services) via Google RBM
CREATE TABLE IF NOT EXISTS rcs_accounts (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  project_id            UUID NOT NULL,
  agent_id              TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  description           TEXT,
  logo_url              TEXT,
  brand_color           TEXT,
  status                TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  credentials_enc       BYTEA,
  sms_fallback_enabled  BOOLEAN NOT NULL DEFAULT true,
  sms_fallback_sender_id UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rcs_accounts_status_ck CHECK (status IN (
    'PENDING_VERIFICATION','VERIFIED','SUSPENDED','DEACTIVATED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS rcs_accounts_agent_id_ux ON rcs_accounts(agent_id);
CREATE INDEX IF NOT EXISTS rcs_accounts_project_idx ON rcs_accounts(project_id);

-- Rich card / carousel templates
CREATE TABLE IF NOT EXISTS rcs_rich_cards (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES rcs_accounts(id) ON DELETE CASCADE,
  project_id      UUID NOT NULL,
  name            TEXT NOT NULL,
  card_type       TEXT NOT NULL DEFAULT 'STANDALONE',
  card_width      TEXT NOT NULL DEFAULT 'MEDIUM',
  media_url       TEXT,
  media_type      TEXT,
  media_height    TEXT NOT NULL DEFAULT 'MEDIUM',
  title           TEXT,
  description     TEXT,
  suggestions     JSONB NOT NULL DEFAULT '[]',
  carousel_cards  JSONB NOT NULL DEFAULT '[]',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rcs_card_type_ck   CHECK (card_type   IN ('STANDALONE','CAROUSEL')),
  CONSTRAINT rcs_card_width_ck  CHECK (card_width  IN ('SMALL','MEDIUM')),
  CONSTRAINT rcs_card_height_ck CHECK (media_height IN ('SHORT','MEDIUM','TALL'))
);
CREATE INDEX IF NOT EXISTS rcs_rich_cards_account_idx ON rcs_rich_cards(account_id);

-- RCS capability cache (TTL-based, checked before every send)
CREATE TABLE IF NOT EXISTS rcs_capability_cache (
  phone_e164  TEXT PRIMARY KEY,
  has_rcs     BOOLEAN NOT NULL,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS rcs_capability_expires_idx ON rcs_capability_cache(expires_at);

-- RCS send events for analytics
CREATE TABLE IF NOT EXISTS rcs_send_events (
  id          UUID DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  account_id  UUID NOT NULL,
  message_id  UUID,
  phone_e164  TEXT NOT NULL,
  card_id     UUID,
  status      TEXT NOT NULL,
  fallback_to TEXT,
  provider_event_id TEXT,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, sent_at)
) PARTITION BY RANGE (sent_at);
CREATE TABLE IF NOT EXISTS rcs_send_events_default PARTITION OF rcs_send_events DEFAULT;
CREATE INDEX IF NOT EXISTS rcs_send_events_project_idx ON rcs_send_events(project_id, sent_at);
-- Region failover orchestration — drains a region and shifts tenant
-- routing to a healthy peer.
--
-- Two ways failover happens:
--   1. Manual: an operator declares "us-east-1 is bad, drain it to eu-west-1"
--      during an incident. We track that decision so it can be audited and
--      so the dashboard shows "in failover" status to enterprise tenants.
--   2. Automatic: the region-health watcher (already shipped) detects 3
--      consecutive failed heartbeats and proposes a failover plan; an
--      on-call must approve to execute (no auto-execute — too dangerous
--      for a system that handles billing/SMS).
--
-- A "plan" is: which source region, which target region, which tenants
-- (multi-region-enabled tenants only — others stay pinned), what services.
-- The "execution" is a state machine: PROPOSED → APPROVED → EXECUTING →
-- COMPLETED|FAILED|ROLLED_BACK. Each transition is timestamped so we can
-- compute RTO post-incident.
--
-- We deliberately do NOT store per-tenant route table here — that lives
-- in the gateway's tenant-region map (Kong plugin / Redis). This table
-- records the failover decision; the gateway plugin applies it.

CREATE TABLE IF NOT EXISTS region_failover_plans (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL CHECK (target_region <> source_region),
    reason          TEXT NOT NULL,
    -- 'MANUAL' | 'AUTO_PROPOSED' (auto-detected by region-health watcher).
    trigger_source  TEXT NOT NULL DEFAULT 'MANUAL'
        CHECK (trigger_source IN ('MANUAL','AUTO_PROPOSED')),
    -- 'PROPOSED' | 'APPROVED' | 'EXECUTING' | 'COMPLETED' | 'FAILED' | 'ROLLED_BACK' | 'REJECTED'
    status          TEXT NOT NULL DEFAULT 'PROPOSED'
        CHECK (status IN ('PROPOSED','APPROVED','EXECUTING','COMPLETED','FAILED','ROLLED_BACK','REJECTED')),
    -- Subset of services to drain. Empty = drain ALL.
    services        TEXT[] NOT NULL DEFAULT '{}',
    -- Subset of tenant ids (multi-region only). Empty = drain ALL multi-region
    -- tenants. We never drain single-region tenants to a different region;
    -- those just see degraded service until source recovers (data residency).
    tenant_ids      UUID[] NOT NULL DEFAULT '{}',
    -- Tenants pinned to specific regions due to compliance (HIPAA/FedRAMP/
    -- EU residency) — populated automatically from tenant.metadata so the
    -- approver can see what they're locked out of moving.
    excluded_tenant_ids UUID[] NOT NULL DEFAULT '{}',
    proposed_by     UUID,
    proposed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_by     UUID,
    approved_at     TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    rolled_back_at  TIMESTAMPTZ,
    -- Free-form notes (incident ID, runbook link, on-call comms).
    notes           TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS region_failover_plans_status_idx
    ON region_failover_plans (status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS region_failover_plans_source_idx
    ON region_failover_plans (source_region, status);

-- Per-step trace within a plan execution: each tenant migration, each
-- service drain. Lets the on-call see exactly which tenants are still
-- mid-failover when the plan is at status=EXECUTING.
CREATE TABLE IF NOT EXISTS region_failover_steps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id         UUID NOT NULL REFERENCES region_failover_plans(id) ON DELETE CASCADE,
    -- 'TENANT_DRAIN' | 'SERVICE_DRAIN' | 'QUEUE_DRAIN' | 'CUTOVER' | 'VERIFY' | 'ROLLBACK'
    step_type       TEXT NOT NULL,
    target_kind     TEXT NOT NULL,         -- 'tenant'|'service'|'queue'|'region'
    target_id       TEXT NOT NULL,
    -- 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED','SKIPPED')),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    error           TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS region_failover_steps_plan_idx
    ON region_failover_steps (plan_id, status, created_at);
-- Per-region service health rollup.
--
-- Multi-region SaaS pins a tenant to a home region (us-east-1 / eu-west-1 /
-- ap-south-1 / etc.). Each service in each region heartbeats in here; the
-- rollup powers (a) the public status page, (b) the internal "is region X
-- degraded?" dashboard, and (c) the failover playbook's "should we cut over"
-- decision input.
--
-- Two tables:
--
--   region_heartbeats — every service heartbeat, kept for 7 days for
--   trending. Append-only, partitioned-friendly (we drop old rows on a
--   nightly sweep).
--
--   region_service_status — the *latest* heartbeat per (region, service).
--   Cheap lookup for the dashboard. Updated via INSERT … ON CONFLICT.

CREATE TABLE IF NOT EXISTS region_heartbeats (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    region          TEXT NOT NULL,
    service         TEXT NOT NULL,
    -- 'OK' | 'DEGRADED' | 'DOWN'. The reporter classifies based on its own
    -- internal SLO; we don't try to infer here.
    status          TEXT NOT NULL CHECK (status IN ('OK','DEGRADED','DOWN')),
    -- p95 service latency in ms over the heartbeat window. Optional for
    -- services that don't have a meaningful single-number latency.
    latency_p95_ms  INTEGER,
    error_rate_bps  INTEGER,             -- basis points (0..10000) for precision
    inflight_count  INTEGER,
    metadata_json   JSONB,
    reported_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS region_heartbeats_recent_idx
    ON region_heartbeats (region, service, reported_at DESC);
CREATE INDEX IF NOT EXISTS region_heartbeats_sweep_idx
    ON region_heartbeats (reported_at);

CREATE TABLE IF NOT EXISTS region_service_status (
    region          TEXT NOT NULL,
    service         TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('OK','DEGRADED','DOWN')),
    latency_p95_ms  INTEGER,
    error_rate_bps  INTEGER,
    inflight_count  INTEGER,
    metadata_json   JSONB,
    -- Set the first time a service goes non-OK; cleared when it recovers.
    incident_started_at TIMESTAMPTZ,
    last_reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (region, service)
);

CREATE INDEX IF NOT EXISTS region_service_status_status_idx
    ON region_service_status (status);
-- Replication lag monitor — per-region, per-stream.
--
-- Multi-region SaaS has *many* replication streams: Postgres logical
-- replication to read replicas (per region), Citus distributed shard
-- replication, ClickHouse materialized-view lag, Kafka mirror-maker
-- topic lag, Debezium CDC, Pulsar geo-replication, S3 cross-region
-- replication. Each has its own way to read "how far behind am I?" and
-- failing over without checking lag is how you lose minutes of data.
--
-- This table is the unified rollup: every replication stream publishes
-- a sample here every 30s; the worker that orchestrates failover reads
-- it to make the cut-over decision. We also alert when lag exceeds
-- per-stream thresholds (e.g., Postgres replica >10s, Kafka topic >60s).

CREATE TABLE IF NOT EXISTS replication_lag_samples (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stream_id       TEXT NOT NULL,
    -- Where the data is flowing from / to. 'us-east-1' -> 'eu-west-1' etc.
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL,
    -- 'POSTGRES','CITUS','CLICKHOUSE','KAFKA','PULSAR','DEBEZIUM','S3'.
    stream_type     TEXT NOT NULL,
    -- Whatever unit each stream reports — we store both seconds (for
    -- alerting) and a `raw_metric` jsonb (for the per-stream native
    -- representation, e.g., Postgres `replay_lag` interval, Kafka offset
    -- delta, ClickHouse part-merge time).
    lag_seconds     DOUBLE PRECISION NOT NULL,
    raw_metric      JSONB,
    sampled_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS replication_lag_samples_stream_idx
    ON replication_lag_samples (stream_id, sampled_at DESC);
CREATE INDEX IF NOT EXISTS replication_lag_samples_sweep_idx
    ON replication_lag_samples (sampled_at);
CREATE INDEX IF NOT EXISTS replication_lag_samples_target_recent_idx
    ON replication_lag_samples (target_region, sampled_at DESC);

-- Stream config + threshold. One row per stream we track.
CREATE TABLE IF NOT EXISTS replication_streams (
    id              TEXT PRIMARY KEY,                      -- e.g. 'pg-us-east-1-to-eu-west-1'
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL,
    stream_type     TEXT NOT NULL,
    description     TEXT,
    -- Failover decision threshold in seconds. Once lag exceeds this for
    -- >threshold_breach_seconds, we page; the orchestrator reads this
    -- field to decide if a region is failover-safe.
    warn_lag_seconds DOUBLE PRECISION NOT NULL DEFAULT 5,
    page_lag_seconds DOUBLE PRECISION NOT NULL DEFAULT 30,
    threshold_breach_seconds INTEGER NOT NULL DEFAULT 60,
    -- Optional: a Slack channel + on-call rotation to page.
    alert_target    TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Reseller / agency tenant hierarchy.
--
-- Some customers are agencies that resell Com0 to their own clients.
-- They need:
--   • Multi-tenant ownership: one agency tenant manages N child tenants.
--   • Visibility: agency operators see + manage child tenants from one
--     login (no juggling logins).
--   • Margin: child tenants are billed by the agency, not directly by us.
--   • Optional white-label: child tenants see the agency's brand.
--
-- We model this as a flat parent→child relation (one-level reseller
-- tree — deep nesting becomes a tax/billing nightmare).

CREATE TABLE IF NOT EXISTS reseller_relationships (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    parent_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    child_tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Margin the agency keeps. Expressed as basis points of underlying
    -- platform cost (e.g. 2500 = 25%). The agency invoices the child
    -- at platform-cost × (1 + margin); we invoice the parent for
    -- platform-cost only.
    margin_bps      INTEGER NOT NULL DEFAULT 0
        CHECK (margin_bps BETWEEN 0 AND 100000),
    -- Billing mode:
    --   PASS_THROUGH — child gets a direct invoice from Com0, agency
    --                  sees usage but doesn't bill.
    --   AGENCY_BILLED — child pays the agency, Com0 invoices the agency
    --                   for aggregated usage.
    billing_mode    TEXT NOT NULL DEFAULT 'PASS_THROUGH'
        CHECK (billing_mode IN ('PASS_THROUGH','AGENCY_BILLED')),
    -- White-label: child sees the agency's brand (logo, domain) in the
    -- hosted pages they expose to their own customers.
    whitelabel_brand JSONB,
    -- Operator-permissions matrix — what the agency can do in the child
    -- account. Defaults to read-only.
    permissions     JSONB NOT NULL DEFAULT '{"read":true,"write":false,"billing":false}',
    -- 'ACTIVE' (current relationship) | 'PAUSED' | 'TERMINATED'.
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','PAUSED','TERMINATED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    terminated_at   TIMESTAMPTZ,
    created_by      UUID,
    -- Each child has at most one parent (a child can't be resold across
    -- two agencies — too much margin double-counting risk).
    UNIQUE (child_tenant_id)
);

CREATE INDEX IF NOT EXISTS reseller_relationships_parent_idx
    ON reseller_relationships (parent_tenant_id, state);
CREATE INDEX IF NOT EXISTS reseller_relationships_active_idx
    ON reseller_relationships (state) WHERE state = 'ACTIVE';

-- Per-period margin ledger — when we bill the agency, we snapshot the
-- platform cost + agency margin per child for auditability.
CREATE TABLE IF NOT EXISTS reseller_margin_ledger (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    relationship_id UUID NOT NULL REFERENCES reseller_relationships(id) ON DELETE CASCADE,
    period_start    TIMESTAMPTZ NOT NULL,
    period_end      TIMESTAMPTZ NOT NULL,
    platform_cost_cents BIGINT NOT NULL,
    agency_margin_cents BIGINT NOT NULL,
    -- Tracks whether this row has been flushed to the billing system.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','INVOICED','VOIDED')),
    invoice_ref     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (relationship_id, period_start, period_end)
);
-- Tenant data-residency migrations.
--
-- A tenant signs up in us-east-1, then six months later their
-- compliance officer says "we need our data in the EU". We move them.
-- This is harder than a snapshot-and-restore because traffic is live —
-- we run a phased migration:
--
--   1. PROVISION  — destination region creates an empty home for the
--                   tenant (Postgres schema + S3 buckets + Kafka
--                   namespace). No traffic.
--   2. BACKFILL   — historical rows ship across via logical
--                   replication. Source still serves live writes.
--   3. CUTOVER    — write path is paused for a few seconds; final
--                   delta replays; tenant.region flips to dest.
--   4. VERIFY     — sample reads on dest to confirm parity.
--   5. CLEANUP    — once verified, source rows are dropped after the
--                   regulatory retention window passes.
--
-- This row tracks where the migration is in that arc. The cutover
-- worker is external; we're the orchestration layer + audit trail.

CREATE TABLE IF NOT EXISTS residency_migrations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    source_region   TEXT NOT NULL,
    destination_region TEXT NOT NULL,
    -- Tracks which logical phase the migration is in.
    phase           TEXT NOT NULL DEFAULT 'PROVISION'
                    CHECK (phase IN ('PROVISION','BACKFILL','CUTOVER','VERIFY','CLEANUP','COMPLETED','FAILED','ROLLED_BACK')),
    -- Lag the operator sees during BACKFILL (how far behind the dest is).
    backfill_lag_seconds INT,
    -- Pre-cutover sanity: did we sample N rows from each table and
    -- confirm equality? Filled in during VERIFY.
    parity_checks_json JSONB,
    -- The instant we paused writes + flipped region.
    cutover_started_at TIMESTAMPTZ,
    cutover_completed_at TIMESTAMPTZ,
    -- Free-form journal — every phase change appends here so the
    -- compliance vault can render a full timeline.
    journal_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    requested_by    UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS residency_migrations_tenant_idx
    ON residency_migrations (tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS residency_migrations_active_idx
    ON residency_migrations (tenant_id)
    WHERE phase NOT IN ('COMPLETED','FAILED','ROLLED_BACK');
-- Generic resource snapshots — versioning for rollback.
--
-- Lots of platform tables already track versions implicitly (the
-- audit log captures every write, the template table has a separate
-- version row). This is the cross-cutting "snapshot any resource +
-- restore later" surface. The motivation is the inevitable Friday-
-- afternoon "I just edited the wrong agent prompt, can we revert?"
-- moment.
--
-- We cover the high-traffic resources (template / agent / webhook /
-- routing rule / sender / saved reply); each row stores the entire
-- state at snapshot time. Restore is a separate flow that the
-- service mediates so we can refuse rollback when a column shape has
-- since changed.

CREATE TABLE IF NOT EXISTS resource_snapshots (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    resource_type   TEXT NOT NULL CHECK (resource_type IN
        ('TEMPLATE','AGENT','WEBHOOK','ROUTING_RULE','SENDER','SAVED_REPLY')),
    resource_id     UUID NOT NULL,
    -- The full state at snapshot time. Schema-light so each resource
    -- type can carry its own keys; the rollback path validates shape.
    snapshot_json   JSONB NOT NULL,
    -- Why we took this snapshot. Helps the picker UI render context.
    reason          TEXT NOT NULL CHECK (reason IN
        ('PRE_EDIT','PRE_DELETE','PRE_ROLLBACK','MANUAL','SCHEDULED')),
    -- For PRE_ROLLBACK rows: which earlier snapshot was being restored.
    rolled_back_from UUID REFERENCES resource_snapshots(id) ON DELETE SET NULL,
    actor_id        UUID,
    actor_kind      TEXT NOT NULL DEFAULT 'OPERATOR',
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS resource_snapshots_resource_idx
    ON resource_snapshots (resource_type, resource_id, created_at DESC);
CREATE INDEX IF NOT EXISTS resource_snapshots_tenant_recent_idx
    ON resource_snapshots (tenant_id, created_at DESC);
-- Inbound conversation routing rules.
--
-- A rule is a matcher → action pair. The inbound dispatcher walks the
-- ordered list of enabled rules per project and applies the first match.
-- "Match" is JSONLogic-flavored predicate over the inbound envelope:
--
--   {
--     "channel": "EMAIL",
--     "to": "support@acme.com",
--     "subject": "...",
--     "bodyContains": "refund",
--     "businessHours": true,
--     "contactSegment": "VIP"
--   }
--
-- Action shapes (one per rule):
--
--   { "kind": "ASSIGN_TEAM", "teamId": "..." }
--   { "kind": "ASSIGN_AGENT", "agentId": "..." }       // AI agent (auto-respond)
--   { "kind": "ASSIGN_QUEUE", "queueName": "billing" }
--   { "kind": "TAG", "tags": ["urgent", "refund"] }
--   { "kind": "AUTO_RESPOND", "templateId": "..." }
--   { "kind": "DROP" }                                  // spam, off-topic
--
-- We keep the rule itself in JSONB on a single row instead of normalizing
-- across many tables — every other choice slows down the inbound hot
-- path with extra joins, and the rule shape is dynamic enough that a
-- relational schema would calcify behavior we want to evolve.

CREATE TABLE IF NOT EXISTS inbound_routing_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    priority        INT NOT NULL DEFAULT 100,             -- lower runs first
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    match_json      JSONB NOT NULL,                       -- predicate
    action_json     JSONB NOT NULL,                       -- action
    -- Health: increment on every match + decision; useful for the
    -- dashboard's "this rule fired 12,847 times in the last 7 days" UI.
    match_count     BIGINT NOT NULL DEFAULT 0,
    last_matched_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inbound_routing_rules_project_priority_idx
    ON inbound_routing_rules (project_id, priority, enabled);
-- Auto-generated seed file for saml_idp_configs

CREATE TABLE IF NOT EXISTS saml_idp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  entry_point TEXT NOT NULL,
  issuer TEXT NOT NULL,
  cert TEXT NOT NULL,
  slo_url TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON saml_idp_configs (tenant_id) WHERE enabled = true;
-- Auto-generated seed file for saml_sp_configs

CREATE TABLE IF NOT EXISTS saml_sp_configs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  sp_cert TEXT NOT NULL,
  sp_private_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ON saml_sp_configs (tenant_id);
-- Saved replies / canned responses library.
--
-- Per-project library of pre-written replies an agent can drop into
-- the conversation pane with a slash-command (`/refund`, `/track`).
-- Each saved reply has a shortcut, channels it's valid for, and a
-- usage counter so the dashboard can rank by popularity.
--
-- Variables in the body follow the standard `{{name}}` convention so
-- replies can pull in `{{contact.firstName}}` etc at render time.

CREATE TABLE IF NOT EXISTS saved_replies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Optional team scope: null means "everyone in the project".
    team_id         UUID,
    title           TEXT NOT NULL,
    shortcut        TEXT NOT NULL,        -- "/refund" — must start with /
    body            TEXT NOT NULL,
    -- Channel allowlist; empty array means "all channels".
    channels        TEXT[] NOT NULL DEFAULT '{}',
    tags            TEXT[] NOT NULL DEFAULT '{}',
    use_count       BIGINT NOT NULL DEFAULT 0,
    last_used_at    TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, shortcut)
);

CREATE INDEX IF NOT EXISTS saved_replies_project_idx
    ON saved_replies (project_id, use_count DESC);
CREATE INDEX IF NOT EXISTS saved_replies_team_idx
    ON saved_replies (team_id) WHERE team_id IS NOT NULL;
-- Scheduled (recurring) imports from S3 / SFTP / HTTPS endpoints.
--
-- `contact-imports` handles one-shot manual uploads. This is the recurring
-- "every morning at 06:00, pull contacts.csv from our S3 bucket and
-- upsert into the platform" surface. We treat it as a cron-style job
-- with file fingerprinting so the same file isn't ingested twice.
--
-- The worker resolves the file (downloads via the configured source),
-- streams it through the same contact-imports pipeline (so dedup + tag
-- handling stays identical), and records an import_run row with
-- counters per outcome.

CREATE TABLE IF NOT EXISTS scheduled_imports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'S3','SFTP','HTTPS_GET'.
    source_kind     TEXT NOT NULL CHECK (source_kind IN ('S3','SFTP','HTTPS_GET')),
    -- Source descriptor (json) — credentials referenced via the `secrets`
    -- module ids; we never persist plaintext creds here.
    source_config   JSONB NOT NULL,
    -- Format and mapping. csv_mapper id resolves column→field semantics.
    file_format     TEXT NOT NULL CHECK (file_format IN ('CSV','JSONL','TSV')),
    csv_mapping_id  UUID,
    -- 5-field cron in tenant's TZ; the worker schedules using the same
    -- parser as scheduled-reports.
    cron_expr       TEXT NOT NULL,
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    next_run_at     TIMESTAMPTZ,
    last_run_at     TIMESTAMPTZ,
    -- Idempotency. SHA-256 of the file we last ingested; re-running on
    -- the same content is a no-op so accidental double-fires (e.g. a
    -- dual-leader scheduler hiccup) don't double-import.
    last_file_sha256 TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scheduled_imports_next_run_idx
    ON scheduled_imports (next_run_at) WHERE enabled = TRUE;
CREATE INDEX IF NOT EXISTS scheduled_imports_project_idx
    ON scheduled_imports (tenant_id, project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS scheduled_import_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scheduled_import_id UUID NOT NULL REFERENCES scheduled_imports(id) ON DELETE CASCADE,
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED','SKIPPED_NO_CHANGE')),
    file_sha256     TEXT,
    rows_total      BIGINT,
    rows_inserted   BIGINT,
    rows_updated    BIGINT,
    rows_skipped    BIGINT,
    rows_errored    BIGINT,
    error_message   TEXT,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scheduled_import_runs_parent_idx
    ON scheduled_import_runs (scheduled_import_id, created_at DESC);
-- Scheduled (future-dated) message jobs
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  channel         TEXT NOT NULL,
  to_address      TEXT NOT NULL,             -- phone, email, or contact ID
  contact_id      UUID,
  template_id     UUID,
  payload_json    JSONB NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  send_at         TIMESTAMPTZ NOT NULL,
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  status          TEXT NOT NULL DEFAULT 'SCHEDULED',
  recurrence_rule TEXT,                      -- iCal RRULE string (NULL = one-shot)
  next_send_at    TIMESTAMPTZ,               -- computed for recurring
  max_occurrences INTEGER,
  sent_count      INTEGER NOT NULL DEFAULT 0,
  message_id      UUID,                      -- populated after send
  cancelled_at    TIMESTAMPTZ,
  cancel_reason   TEXT,
  created_by      UUID NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT sm_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','PUSH','IN_APP','RCS','VOICE')),
  CONSTRAINT sm_status_ck  CHECK (status IN (
    'SCHEDULED','SENDING','SENT','FAILED','CANCELLED','PAUSED'))
);
CREATE INDEX IF NOT EXISTS scheduled_messages_send_at_idx
  ON scheduled_messages(send_at) WHERE status = 'SCHEDULED';
CREATE INDEX IF NOT EXISTS scheduled_messages_project_idx ON scheduled_messages(project_id, created_at);
CREATE INDEX IF NOT EXISTS scheduled_messages_next_send_idx
  ON scheduled_messages(next_send_at) WHERE status = 'SCHEDULED' AND recurrence_rule IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_messages_idempotency_ux
  ON scheduled_messages(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Execution history per scheduled message (recurring jobs append rows here)
CREATE TABLE IF NOT EXISTS scheduled_message_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scheduled_id    UUID NOT NULL REFERENCES scheduled_messages(id) ON DELETE CASCADE,
  occurrence_num  INTEGER NOT NULL,
  send_at         TIMESTAMPTZ NOT NULL,
  sent_at         TIMESTAMPTZ,
  message_id      UUID,
  status          TEXT NOT NULL,
  error_msg       TEXT,
  CONSTRAINT smr_status_ck CHECK (status IN ('SENT','FAILED','SKIPPED'))
);
CREATE INDEX IF NOT EXISTS smr_scheduled_idx ON scheduled_message_runs(scheduled_id, occurrence_num);
-- Scheduled digest reports.
--
-- Operators want a Monday-morning email with last week's send volume,
-- DLQ depth, top failing webhooks, etc. Setting up a Slack pipeline
-- for this is overkill — we build it once + every project gets it.
--
-- Two tables: the schedule (who, what, when) and the deliveries (what
-- was sent + when). Deliveries doubles as a render-replay log: if a
-- subscriber asks "where's my report?", operators can re-render the
-- exact body that was sent.

CREATE TABLE IF NOT EXISTS scheduled_reports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- Which sections to include. Empty = every default section.
    sections        TEXT[] NOT NULL DEFAULT '{}',
    -- Cron expression in UTC. We parse + validate at create time.
    cron_expr       TEXT NOT NULL,
    -- Recipients — email addresses, deduped, validated at create time.
    recipients      TEXT[] NOT NULL,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at     TIMESTAMPTZ,
    next_run_at     TIMESTAMPTZ,
    created_by      UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scheduled_reports_due_idx
    ON scheduled_reports (next_run_at)
    WHERE enabled = TRUE;

CREATE TABLE IF NOT EXISTS scheduled_report_deliveries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id       UUID NOT NULL REFERENCES scheduled_reports(id) ON DELETE CASCADE,
    period_start    TIMESTAMPTZ NOT NULL,
    period_end      TIMESTAMPTZ NOT NULL,
    rendered_html   TEXT NOT NULL,
    rendered_text   TEXT NOT NULL,
    recipients      TEXT[] NOT NULL,
    delivered_count INT NOT NULL DEFAULT 0,
    failed_count    INT NOT NULL DEFAULT 0,
    delivered_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scheduled_report_deliveries_report_idx
    ON scheduled_report_deliveries (report_id, delivered_at DESC);
-- Contact segments: saved filter sets + static lists for targeting.
-- Dynamic segments recompute membership at send time using the DSL;
-- static segments hold an explicit contact_id set. Materialised counts
-- are refreshed by the segment-refresh worker (once per hour for large
-- tenants; immediate for manual refreshes).

CREATE TABLE segments (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  name            VARCHAR(120)  NOT NULL,
  description     VARCHAR(280),
  kind            VARCHAR(20)   NOT NULL DEFAULT 'DYNAMIC'
                                CHECK (kind IN ('DYNAMIC','STATIC')),
  filter_dsl      JSONB,                     -- compiled DSL (see segments.service.ts)
  nl_query        TEXT,                      -- original natural-language query (if AI-built)
  contact_count   INT           NOT NULL DEFAULT 0,
  last_refreshed_at TIMESTAMPTZ,
  next_refresh_at TIMESTAMPTZ,
  is_refreshing   BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

CREATE INDEX ON segments (tenant_id, project_id) WHERE deleted_at IS NULL;
-- Refresh worker scan
CREATE INDEX ON segments (next_refresh_at)
  WHERE kind = 'DYNAMIC' AND NOT is_refreshing AND deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Static segment membership (only populated when kind = 'STATIC').

CREATE TABLE segment_members (
  segment_id  UUID        NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  contact_id  UUID        NOT NULL,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX ON segment_members (contact_id);

-- ------------------------------------------------------------------ --
-- Computed membership cache for dynamic segments.
-- Written by the refresh worker; queried by the send pipeline.

CREATE TABLE segment_membership_cache (
  segment_id  UUID        NOT NULL,
  contact_id  UUID        NOT NULL,
  cached_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX ON segment_membership_cache (segment_id, cached_at DESC);
-- Batch-lookup: "is contact X in any of these segments?"
CREATE INDEX ON segment_membership_cache (contact_id);

-- ------------------------------------------------------------------ --

CREATE TABLE segment_refresh_log (
  id              UUID        DEFAULT gen_random_uuid(),
  segment_id      UUID        NOT NULL,
  tenant_id       UUID        NOT NULL,
  contact_count   INT,
  duration_ms     INT,
  triggered_by    VARCHAR(40) NOT NULL DEFAULT 'scheduler',
  refreshed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, refreshed_at)
) PARTITION BY RANGE (refreshed_at);

CREATE TABLE segment_refresh_log_default
  PARTITION OF segment_refresh_log DEFAULT;

CREATE INDEX ON segment_refresh_log (segment_id, refreshed_at DESC);
-- Unified sender identity lifecycle.
--
-- A SenderIdentity is any address or number a tenant uses to send from:
--   SMS/voice: long-code phone number, short code, toll-free number
--   Email:     from-address + domain (DKIM/SPF verified)
--   WhatsApp:  WABA phone number ID
--   RCS:       verified agent
--   Push:      FCM sender ID / APNs topic (lighter)
--   Social:    Instagram account, Telegram bot handle
--
-- A single lifecycle tracks the identity from registration through
-- verification, active use, suspension, and retirement. Every status
-- transition is appended to sender_identity_events so ops can see the
-- exact history ("number retired by admin on 2026-03-01 reason: porting out").
--
-- Verification details (OTP confirmations, domain DNS checks, WABA
-- approvals) land in sender_identity_verifications.

CREATE TABLE IF NOT EXISTS sender_identities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    -- 'SMS_LONG_CODE' | 'SMS_SHORT_CODE' | 'SMS_TOLL_FREE' | 'SMS_SENDER_ID'
    -- | 'EMAIL_ADDRESS' | 'WHATSAPP_NUMBER' | 'RCS_AGENT'
    -- | 'PUSH_FCM' | 'PUSH_APNS' | 'SOCIAL_INSTAGRAM' | 'SOCIAL_TELEGRAM'
    kind            TEXT NOT NULL,
    -- Human-readable display name shown in the dashboard.
    display_name    TEXT NOT NULL,
    -- The actual address/number/ID in canonical form.
    address         TEXT NOT NULL,
    -- Provider that manages this identity ('twilio','meta','sendgrid', etc.)
    provider        TEXT,
    -- Provider-side ID (Twilio SID, Meta phone number ID, etc.)
    provider_id     TEXT,
    -- Status lifecycle.
    -- 'PENDING' → 'VERIFYING' → 'ACTIVE' → 'SUSPENDED' → 'RETIRED'
    --           → 'REJECTED' (verification failed)
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN
            ('PENDING','VERIFYING','VERIFIED','ACTIVE','SUSPENDED','FAILED','RETIRED','REJECTED')),
    -- Optional capabilities list ('SMS','MMS','VOICE','WHATSAPP', etc.)
    capabilities    TEXT[] NOT NULL DEFAULT '{}',
    -- Country where the identity is registered (ISO-3166-1 alpha-2).
    country_code    TEXT,
    -- Whether this is the default sender for a given channel in the project.
    is_default      BOOLEAN NOT NULL DEFAULT FALSE,
    -- Channel-specific config (JSONB for flexibility per kind).
    config_json     JSONB NOT NULL DEFAULT '{}',
    lifecycle_json  JSONB NOT NULL DEFAULT '{}',
    -- Warm-up state for email IPs / shared pools.
    warmup_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
    warmup_day      INTEGER NOT NULL DEFAULT 0,
    notes           TEXT,
    verified_at     TIMESTAMPTZ,
    retired_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identities_tenant_kind_idx
    ON sender_identities (tenant_id, project_id, kind, status);
CREATE INDEX IF NOT EXISTS sender_identities_address_idx
    ON sender_identities (address, kind);

-- Immutable status-change log.
CREATE TABLE IF NOT EXISTS sender_identity_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_id     UUID NOT NULL REFERENCES sender_identities(id) ON DELETE CASCADE,
    from_status     TEXT,
    to_status       TEXT NOT NULL,
    reason          TEXT,
    actor_id        UUID,
    actor_kind      TEXT,           -- 'tenant_member' | 'auto' | 'provider_webhook'
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identity_events_identity_idx
    ON sender_identity_events (identity_id, occurred_at DESC);

-- Per-identity verification tasks (DNS checks, OTP rounds, WABA submit).
CREATE TABLE IF NOT EXISTS sender_identity_verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    identity_id     UUID NOT NULL REFERENCES sender_identities(id) ON DELETE CASCADE,
    -- 'DNS_SPF' | 'DNS_DKIM' | 'DNS_DMARC' | 'OTP_CALL' | 'OTP_SMS'
    -- | 'DOMAIN_OWNERSHIP' | 'WABA_SUBMIT' | 'WABA_APPROVED' | 'TCR_SUBMIT'
    check_kind      TEXT NOT NULL,
    -- 'PENDING' | 'PASSED' | 'FAILED' | 'SKIPPED'
    result          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (result IN ('PENDING','PASSED','FAILED','SKIPPED')),
    -- Raw response / DNS record found / provider response.
    detail          TEXT,
    -- How many retries remain before giving up.
    retries_left    INTEGER NOT NULL DEFAULT 3,
    next_check_at   TIMESTAMPTZ,
    checked_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sender_identity_verifications_identity_idx
    ON sender_identity_verifications (identity_id, check_kind);
CREATE INDEX IF NOT EXISTS sender_identity_verifications_pending_idx
    ON sender_identity_verifications (next_check_at ASC)
    WHERE result = 'PENDING' AND next_check_at IS NOT NULL;
-- Auto-generated seed file for short_link_clicks

CREATE TABLE IF NOT EXISTS short_link_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id UUID NOT NULL,
  contact_id UUID,
  country_code TEXT,
  region_code TEXT,
  ip_prefix TEXT,
  client_type TEXT NOT NULL DEFAULT 'UNKNOWN',
  is_unique BOOLEAN NOT NULL DEFAULT false,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON short_link_clicks (link_id, ip_prefix, clicked_at DESC);
-- Short URL service + per-recipient click tracking.
--
-- Links in SMS/WhatsApp/email are shortened through our domain so we can:
--   1. Fit in the 160-char SMS budget.
--   2. Track individual clicks (who clicked, when, from where).
--   3. Rotate destination without re-sending (link rot mitigation).
--   4. Enforce expiry (compliance: don't track recipients indefinitely).
--
-- Per-project custom domains ('lnk.acme.com') are supported via a CNAME
-- + TLS wildcard cert workflow identical to the sender domain onboarding.
-- Fallback: shared domain 'c0.link'.
--
-- Click events are lightweight rows here then batched into ClickHouse
-- for analytics. We intentionally do NOT store the full User-Agent or
-- IP in Postgres (PII) — only a coarse geo bucket and a truncated hash
-- of the IP for dedup.

CREATE TABLE IF NOT EXISTS short_links (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- The slug appended to the domain, e.g. 'aBc3x'.
    slug            TEXT NOT NULL,
    -- Which custom (or shared) domain hosts this slug.
    domain          TEXT NOT NULL DEFAULT 'c0.link',
    destination_url TEXT NOT NULL,
    -- Optional UTM params to append when redirecting.
    utm_source      TEXT,
    utm_medium      TEXT,
    utm_campaign    TEXT,
    utm_content     TEXT,
    -- Parent message this link was embedded in (nullable for standalone links).
    message_id      UUID,
    -- Campaign/template reference for attribution.
    campaign_id     UUID,
    -- Per-recipient personalization: if set, this link was generated for one
    -- specific contact (allows click→contact attribution without tokens).
    contact_id      UUID,
    -- 'ACTIVE' | 'EXPIRED' | 'DISABLED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','EXPIRED','DISABLED')),
    expires_at      TIMESTAMPTZ,
    click_count     BIGINT NOT NULL DEFAULT 0,
    unique_click_count BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain, slug)
);
CREATE INDEX IF NOT EXISTS short_links_project_status_idx
    ON short_links (project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS short_links_message_idx
    ON short_links (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS short_links_contact_idx
    ON short_links (contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS short_links_expiry_idx
    ON short_links (expires_at) WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

-- Per-click events. Kept for 90 days then purged (configurable via
-- per-project retention policy).
CREATE TABLE IF NOT EXISTS short_link_clicks (
    id              UUID DEFAULT gen_random_uuid(),
    link_id         UUID NOT NULL REFERENCES short_links(id) ON DELETE CASCADE,
    contact_id      UUID,
    -- Coarse geo only (country + region code). No city.
    country_code    TEXT,
    region_code     TEXT,
    -- Truncated: first 3 octets of IPv4 only (e.g. '203.0.113.x').
    ip_prefix       TEXT,
    -- 'WEB' | 'MOBILE_APP' | 'EMAIL_CLIENT' | 'UNKNOWN'
    client_type     TEXT NOT NULL DEFAULT 'UNKNOWN',
    -- Whether this was the first click from this ip_prefix+link combo.
    is_unique       BOOLEAN NOT NULL DEFAULT FALSE,
    clicked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (id, clicked_at)
) PARTITION BY RANGE (clicked_at);
-- Monthly partitions created by the maintenance worker.
CREATE TABLE IF NOT EXISTS short_link_clicks_default
    PARTITION OF short_link_clicks DEFAULT;
CREATE INDEX IF NOT EXISTS short_link_clicks_link_idx
    ON short_link_clicks (link_id, clicked_at DESC);
CREATE INDEX IF NOT EXISTS short_link_clicks_contact_idx
    ON short_link_clicks (contact_id, clicked_at DESC)
    WHERE contact_id IS NOT NULL;
-- SIEM forwarders — push audit events to a customer's SOC stack.
--
-- Pull-based export covers DSR + occasional evidence pulls; SOC teams
-- want continuous tail-the-log streaming. We ship a forwarder per
-- tenant that reads `audit_events` from a watermark and POSTs CEF or
-- LEEF lines to the customer's collector (HTTPS endpoint or syslog
-- relay sidecar). The watermark is per-forwarder so a flaky endpoint
-- can catch up without losing rows.
--
-- We store a hashed "shared secret" the customer's collector verifies
-- against; the forwarder signs each batch with HMAC-SHA256 over the
-- raw body so the collector can detect tampering in transit.

CREATE TABLE IF NOT EXISTS siem_forwarders (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'CEF' (ArcSight, Splunk CIM) | 'LEEF' (QRadar) | 'JSON' (generic).
    format          TEXT NOT NULL CHECK (format IN ('CEF','LEEF','JSON')),
    -- 'HTTPS' (POST batches) | 'SYSLOG_TLS' (line-per-event over TCP+TLS).
    transport       TEXT NOT NULL CHECK (transport IN ('HTTPS','SYSLOG_TLS')),
    endpoint        TEXT NOT NULL,
    -- Hashed shared secret. The forwarder uses the cleartext to HMAC-
    -- sign batches; we never need it back, only on the wire.
    secret_hash     TEXT NOT NULL,
    -- Optional: filter to a subset of actions / resource types. The
    -- forwarder skips rows that don't match.
    action_prefix   TEXT,
    resource_type   TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Watermark: highest (created_at, id) we've shipped. Tuple-cursor
    -- so we don't double-send rows that share a millisecond timestamp.
    cursor_at       TIMESTAMPTZ,
    cursor_id       UUID,
    last_success_at TIMESTAMPTZ,
    last_failure_at TIMESTAMPTZ,
    last_failure_reason TEXT,
    -- Backoff state: count of consecutive failures; reset on success.
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS siem_forwarders_tenant_idx
    ON siem_forwarders (tenant_id, enabled);
-- Worker sweep order: stale enabled forwarders first.
CREATE INDEX IF NOT EXISTS siem_forwarders_sweep_idx
    ON siem_forwarders (enabled, last_success_at NULLS FIRST);
-- Slack notification destinations.
--
-- Operators wire one or more Slack incoming-webhook URLs per tenant
-- and route specific event topics to each. Common patterns:
--
--   • #status     ← incident.created, incident.updated, incident.resolved
--   • #billing    ← billing.budget_threshold, billing.invoice_paid
--   • #oncall     ← webhook.dlq.spike, dispatcher.circuit_open
--
-- The webhook URL is sensitive (anyone with it can post to the channel
-- as the integration), so we wrap it under the tenant DEK using the
-- secrets service. The plaintext only lives in the bridge worker's
-- memory at delivery time.

CREATE TABLE IF NOT EXISTS slack_destinations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- AES-256-GCM ciphertext + IV + tag, wrapped under the tenant DEK.
    webhook_cipher  TEXT NOT NULL,
    webhook_iv      TEXT NOT NULL,
    webhook_tag     TEXT NOT NULL,
    webhook_kid     TEXT NOT NULL,
    -- Destination metadata visible to the operator UI.
    channel_hint    TEXT,                              -- e.g. "#status"
    -- Topics this destination cares about. Empty = no fanout.
    topics          TEXT[] NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Health.
    last_delivery_at TIMESTAMPTZ,
    consecutive_fails INT NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS slack_destinations_tenant_idx
    ON slack_destinations (tenant_id, enabled);
-- Conversation SLA policies + breach events.
--
-- Each project picks zero-or-more SLA policies. A policy says "for
-- conversations matching this filter, first-response must happen
-- within X minutes and resolution within Y minutes". The conversation
-- service computes against the policy on every state change; breaches
-- raise a row in `conversation_sla_breaches` for the operator inbox.
--
-- We deliberately let policies overlap. The narrowest matching policy
-- wins on conflict (more specific = lower `policy.priority` value).

CREATE TABLE IF NOT EXISTS sla_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Selectors: which conversations this applies to.
    channels        TEXT[] NOT NULL DEFAULT '{}',         -- empty = all
    priority_levels TEXT[] NOT NULL DEFAULT '{}',         -- LOW/MEDIUM/HIGH/CRITICAL — empty = all
    contact_segments UUID[] NOT NULL DEFAULT '{}',
    -- Timer thresholds.
    first_response_minutes INT,                            -- null = no FR target
    resolution_minutes     INT,                            -- null = no resolution target
    -- Business-hours gate. If true, the timer pauses outside the
    -- project's business hours. Useful for B2B support that doesn't
    -- run a 24/7 desk.
    business_hours_only BOOLEAN NOT NULL DEFAULT FALSE,
    -- Lower = more specific = wins ties.
    priority        INT NOT NULL DEFAULT 100,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sla_policies_project_idx
    ON sla_policies (project_id, enabled, priority);

CREATE TABLE IF NOT EXISTS conversation_sla_breaches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    policy_id       UUID NOT NULL REFERENCES sla_policies(id) ON DELETE CASCADE,
    breach_kind     TEXT NOT NULL CHECK (breach_kind IN ('FIRST_RESPONSE','RESOLUTION')),
    target_minutes  INT NOT NULL,
    actual_minutes  INT,                                  -- null until the relevant event lands
    breached_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,                          -- when the underlying timer eventually completed
    notified        BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS sla_breaches_project_open_idx
    ON conversation_sla_breaches (project_id, breached_at DESC)
    WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS sla_breaches_conversation_idx
    ON conversation_sla_breaches (conversation_id);
-- Smart segments — natural-language → segment definition.
--
-- `segments` already stores ordinary contact segments (column filters,
-- list memberships). Smart segments are the AI-translated layer:
-- marketer types "users in Europe who haven't opened an email in 30
-- days but clicked something last quarter", the AI plane emits a
-- compiled segment expression (column predicates + ClickHouse SQL
-- subquery for behavioral filters), we persist both and refresh the
-- materialized membership on a cron.
--
-- Persisting both the prompt and the compiled expression means we can:
--   • Replay the same NL prompt against a smarter model later.
--   • Show the marketer exactly what we're computing.
--   • Let them tweak the compiled expression by hand if the NL miss.

CREATE TABLE IF NOT EXISTS smart_segments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- The original NL prompt.
    nl_prompt       TEXT NOT NULL,
    -- The compiled expression — a JSON object:
    --   { columnPredicates: [...], clickhouseSql: "...", joinedTables: [...] }
    -- Hand-editable; we recompile from NL only when explicitly re-requested.
    compiled        JSONB NOT NULL,
    -- Which model produced the current compilation. Helps with
    -- "was this segment generated when we were on gpt-4-mini? rerun."
    compiler_model  TEXT,
    -- 0..1 confidence the compiler emitted. Sub-0.5 prompts the
    -- dashboard to require human review before activation.
    compiler_confidence DOUBLE PRECISION,
    -- 'DRAFT' | 'ACTIVE' | 'ARCHIVED'. Drafts won't be used by campaigns.
    state           TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (state IN ('DRAFT','ACTIVE','ARCHIVED')),
    -- Cached membership count + freshness.
    member_count    BIGINT,
    last_refreshed_at TIMESTAMPTZ,
    -- Refresh policy — how often the worker recomputes. NULL = manual.
    refresh_cron    TEXT,
    next_refresh_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS smart_segments_project_idx
    ON smart_segments (tenant_id, project_id, state);
CREATE INDEX IF NOT EXISTS smart_segments_refresh_idx
    ON smart_segments (next_refresh_at) WHERE state = 'ACTIVE' AND next_refresh_at IS NOT NULL;

-- Materialized membership snapshots. We keep a single row per
-- (segment, contact); refresh recomputes the set, then swaps the
-- materialized rows atomically.
CREATE TABLE IF NOT EXISTS smart_segment_members (
    segment_id      UUID NOT NULL REFERENCES smart_segments(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Refresh batch id — incremented each refresh. The atomic swap
    -- pattern: insert new rows with the new batch id, delete old rows.
    batch_id        UUID NOT NULL,
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX IF NOT EXISTS smart_segment_members_batch_idx
    ON smart_segment_members (segment_id, batch_id);
-- SMS rate cards + least-cost routing (LCR).
--
-- Every SMS provider (Twilio, Vonage, MessageBird, Plivo, etc.) has a
-- per-destination-country rate sheet. For a given destination country
-- the cheapest provider can vary by 5–40%; routing to whoever's cheapest
-- (while respecting deliverability and compliance) is real money saved.
--
-- Two layers:
--
--   sms_rate_cards         — the price-and-deliverability sheet, one row
--                            per (provider, mcc_mnc OR country, source-type)
--                            tuple. Updated from carrier portals (mostly
--                            manual, sometimes via provider API).
--   sms_routing_decisions  — pre-computed best-provider-per-destination
--                            cache. Refreshed every time a rate card row
--                            changes; dispatcher reads this cache for
--                            sub-millisecond routing decisions instead of
--                            recomputing on every send.
--
-- Tie-break order when costs equal: provider with higher recent delivery
-- rate wins (joined from provider_health table at refresh time).

CREATE TABLE IF NOT EXISTS sms_rate_cards (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider            TEXT NOT NULL,           -- 'twilio'|'vonage'|'messagebird'|...
    -- Either country-level or carrier-level. carrier_mccmnc takes precedence
    -- over country when both rows exist.
    country_code        TEXT,                    -- ISO-3166 alpha-2 e.g. 'US'
    carrier_mccmnc      TEXT,                    -- e.g. '310410' for AT&T US
    -- 'MARKETING'|'OTP'|'TRANSACTIONAL'|'ALL' — some providers price by traffic
    -- type (especially in India and LatAm).
    traffic_type        TEXT NOT NULL DEFAULT 'ALL'
        CHECK (traffic_type IN ('MARKETING','OTP','TRANSACTIONAL','ALL')),
    -- Direction. Most rate cards are OUTBOUND; inbound is often free but
    -- some toll-free numbers charge per inbound segment.
    direction           TEXT NOT NULL DEFAULT 'OUTBOUND'
        CHECK (direction IN ('OUTBOUND','INBOUND')),
    -- Price per message segment in micro-units of currency_code (avoids float).
    -- 7500 in 'USD' = $0.0075.
    price_micros        BIGINT NOT NULL CHECK (price_micros >= 0),
    currency_code       TEXT NOT NULL DEFAULT 'USD',
    -- Optional per-segment surcharge for unicode/UCS-2 messages.
    unicode_surcharge_micros BIGINT NOT NULL DEFAULT 0,
    -- Deliverability hint (0–1). Used as tie-breaker. Manually maintained
    -- or computed from provider_health observations.
    deliverability_hint NUMERIC(4,3),
    effective_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_until     TIMESTAMPTZ,
    source              TEXT,                    -- 'manual'|'provider_api'|'csv_import'
    notes               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Either country_code or carrier_mccmnc must be present (not both null).
    CHECK (country_code IS NOT NULL OR carrier_mccmnc IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sms_rate_cards_country_idx
    ON sms_rate_cards (country_code, traffic_type, direction, effective_from DESC);
CREATE INDEX IF NOT EXISTS sms_rate_cards_mccmnc_idx
    ON sms_rate_cards (carrier_mccmnc, traffic_type, direction, effective_from DESC)
    WHERE carrier_mccmnc IS NOT NULL;
CREATE INDEX IF NOT EXISTS sms_rate_cards_provider_idx
    ON sms_rate_cards (provider, effective_from DESC);

CREATE TABLE IF NOT EXISTS sms_routing_decisions (
    -- Composite key: who we're routing to.
    country_code        TEXT NOT NULL,
    carrier_mccmnc      TEXT NOT NULL DEFAULT '',  -- '' if country-only
    traffic_type        TEXT NOT NULL,
    -- Ordered provider preference for this destination (cheapest first).
    -- Stored as JSONB array of {provider, priceMicros, currency, deliverabilityHint}.
    providers           JSONB NOT NULL,
    -- When this decision was last refreshed. Stale decisions are recomputed
    -- by a daily background job.
    refreshed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (country_code, carrier_mccmnc, traffic_type)
);
CREATE INDEX IF NOT EXISTS sms_routing_decisions_refresh_idx
    ON sms_routing_decisions (refreshed_at);

-- Per-tenant overrides. Some enterprise customers BYO their own Twilio
-- subaccount or refuse to use a particular provider (e.g. compliance).
-- The router consults this first before falling back to the global table.
CREATE TABLE IF NOT EXISTS sms_routing_overrides (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    country_code        TEXT,                    -- nullable = all countries
    -- 'ALLOW' = force this provider; 'DENY' = skip this provider.
    mode                TEXT NOT NULL CHECK (mode IN ('ALLOW','DENY','PIN')),
    provider            TEXT NOT NULL,
    priority            INTEGER NOT NULL DEFAULT 100,
    reason              TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sms_routing_overrides_tenant_idx
    ON sms_routing_overrides (tenant_id, project_id, country_code, priority);
-- Social DM platform accounts (per project)
CREATE TABLE IF NOT EXISTS social_dm_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL,
  platform            TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  platform_account_id TEXT NOT NULL,
  credentials_enc     BYTEA,
  webhook_secret      TEXT,
  status              TEXT NOT NULL DEFAULT 'ACTIVE',
  scopes              TEXT[] NOT NULL DEFAULT '{}',
  metadata_json       JSONB NOT NULL DEFAULT '{}',
  token_expires_at    TIMESTAMPTZ,
  last_webhook_at     TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT social_dm_platform_ck CHECK (platform IN (
    'INSTAGRAM','MESSENGER','TELEGRAM','LINE','X','DISCORD','SLACK_CONNECT')),
  CONSTRAINT social_dm_status_ck  CHECK (status IN (
    'ACTIVE','SUSPENDED','TOKEN_EXPIRED','DISCONNECTED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS social_dm_accounts_project_platform_account_ux
  ON social_dm_accounts(project_id, platform, platform_account_id);
CREATE INDEX IF NOT EXISTS social_dm_accounts_project_idx ON social_dm_accounts(project_id);

-- Inbound routing rules per account
CREATE TABLE IF NOT EXISTS social_dm_routing_rules (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id              UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  priority                INTEGER NOT NULL DEFAULT 0,
  match_keywords          TEXT[] NOT NULL DEFAULT '{}',
  match_user_tags         TEXT[] NOT NULL DEFAULT '{}',
  default_assignee_id     UUID,
  auto_reply_template_id  UUID,
  conversation_tag        TEXT,
  is_active               BOOLEAN NOT NULL DEFAULT true,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_dm_routing_account_priority_idx
  ON social_dm_routing_rules(account_id, priority) WHERE is_active = true;

-- Normalized sender profiles (one per platform user per account)
CREATE TABLE IF NOT EXISTS social_dm_sender_profiles (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  platform_user_id TEXT NOT NULL,
  display_name     TEXT,
  username         TEXT,
  avatar_url       TEXT,
  follower_count   INTEGER,
  contact_id       UUID,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata_json    JSONB NOT NULL DEFAULT '{}',
  UNIQUE (account_id, platform_user_id)
);
CREATE INDEX IF NOT EXISTS social_dm_profiles_contact_idx
  ON social_dm_sender_profiles(contact_id) WHERE contact_id IS NOT NULL;

-- Per-account daily send quota (platform-enforced limits)
CREATE TABLE IF NOT EXISTS social_dm_send_quota (
  account_id    UUID PRIMARY KEY REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  quota_date    DATE NOT NULL DEFAULT CURRENT_DATE,
  sends_today   INTEGER NOT NULL DEFAULT 0,
  daily_limit   INTEGER NOT NULL DEFAULT 1000,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Token refresh log for expiring OAuth tokens
CREATE TABLE IF NOT EXISTS social_dm_token_refreshes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  outcome     TEXT NOT NULL,
  error_msg   TEXT,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT social_dm_refresh_outcome_ck CHECK (outcome IN ('SUCCESS','FAILED','REVOKED'))
);
CREATE INDEX IF NOT EXISTS social_dm_token_refreshes_account_idx
  ON social_dm_token_refreshes(account_id, refreshed_at);
-- SSO / SAML / OIDC configuration per tenant.
--
-- Enterprise tenants on Business + Enterprise tiers can enforce SSO so
-- every team member authenticates via their corporate IdP rather than
-- username+password. We support:
--
--   SAML 2.0  — Okta, Azure AD (Entra), PingFederate, ADFS, OneLogin,
--               JumpCloud. Tenant provides their IdP metadata XML (or URL).
--               We expose our SP metadata at /auth/saml/:tenantSlug/metadata.
--
--   OIDC      — any OIDC provider (Google Workspace, Cognito, Auth0,
--               Keycloak). Tenant provides issuer URL + client_id +
--               client_secret (encrypted with tenant DEK).
--
-- One tenant can have multiple configs (e.g., SAML for most users + OIDC
-- for a contractor pool) but only one per protocol per tenant is ACTIVE at
-- a time. The `default_config` flag picks which one Passport tries first.

CREATE TABLE IF NOT EXISTS sso_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    protocol        TEXT NOT NULL CHECK (protocol IN ('SAML','OIDC')),
    -- 'ACTIVE' | 'TESTING' | 'DISABLED'. TESTING = allows SSO login but
    -- doesn't enforce it (fallback to password still works).
    status          TEXT NOT NULL DEFAULT 'TESTING'
        CHECK (status IN ('ACTIVE','TESTING','DISABLED')),
    default_config  BOOLEAN NOT NULL DEFAULT FALSE,
    -- SAML fields
    idp_metadata_url    TEXT,
    idp_metadata_xml    TEXT,
    sp_entity_id        TEXT,
    assertion_consumer_url TEXT,
    -- Attribute mappings: IdP attribute name -> Com0 field.
    -- e.g. {"email":"http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"}
    attribute_map   JSONB,
    -- OIDC fields
    issuer_url      TEXT,
    client_id       TEXT,
    -- Encrypted with tenant DEK. Never returned to clients.
    client_secret_enc TEXT,
    scopes          TEXT[] DEFAULT ARRAY['openid','email','profile'],
    -- JIT provisioning: auto-create TenantMember on first SSO login.
    jit_provisioning    BOOLEAN NOT NULL DEFAULT TRUE,
    -- Default role assigned to JIT-provisioned members.
    jit_default_role    TEXT NOT NULL DEFAULT 'VIEWER',
    -- Domain hint: SSO kicks in when the login email matches this domain.
    domain_hint     TEXT,
    -- When non-null, SSO is enforced — password login is rejected.
    enforced_at     TIMESTAMPTZ,
    enforced_by     UUID,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS sso_configs_default_idx
    ON sso_configs (tenant_id) WHERE default_config = TRUE AND status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS sso_configs_tenant_idx
    ON sso_configs (tenant_id);
CREATE INDEX IF NOT EXISTS sso_configs_domain_idx
    ON sso_configs (domain_hint) WHERE domain_hint IS NOT NULL;
-- Step-up auth challenges for sensitive operations.
--
-- A logged-in session is fine for the 90% of operations. For the 10%
-- that are financially or security-sensitive — rotating API keys,
-- changing billing payment method, exporting PII via DSR, revoking an
-- OAuth grant, modifying SSO config — we want a *fresh* proof of
-- identity. Step-up issues a short-lived challenge bound to (user,
-- action, resource); the user clears it via WebAuthn, TOTP, or
-- email-magic-link, and the operation goes through with a stamped
-- step-up token attached.
--
-- The challenge has a small TTL (5 min by default) so a credential
-- shared by an attacker after the user already proved up doesn't
-- carry forward across actions — every sensitive action requires its
-- own challenge.
--
-- Distinct from the existing `step-up-flows` module (a future home
-- for full passwordless setup); this is the per-action challenge log.

CREATE TABLE IF NOT EXISTS step_up_challenges (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    -- The action the challenge gates. Allowlisted in service code.
    action          TEXT NOT NULL,
    -- Optional resource scope (the api key id being rotated, the
    -- payment method being changed, etc).
    resource_type   TEXT,
    resource_id     TEXT,
    -- 'WEBAUTHN' | 'TOTP' | 'EMAIL_LINK' | 'SMS_OTP'. We accept any of
    -- the user's enrolled factors.
    accepted_factors TEXT[] NOT NULL,
    -- 'PENDING' | 'PASSED' | 'FAILED' | 'EXPIRED'.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','PASSED','FAILED','EXPIRED')),
    -- Factor actually used to clear the challenge.
    cleared_with    TEXT,
    -- Short-lived (~5 min). After expiry the row stays for audit but
    -- no longer counts as proof.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- The token returned to the client when PASSED — bind to the
    -- specific (user, action, resource) tuple. Service verifies the
    -- tuple on every sensitive call.
    token_hash      TEXT,
    -- IP/UA captured for audit.
    ip_address      INET,
    user_agent      TEXT,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS step_up_challenges_user_idx
    ON step_up_challenges (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS step_up_challenges_state_idx
    ON step_up_challenges (state, expires_at);
-- Multi-step verification flows.
--
-- A "step-up flow" is a session that requires N independent factors to
-- complete before authorizing a sensitive action — wire transfers,
-- changing payout details, exporting PHI, etc.
--
-- Why a separate flow vs just calling /verify N times: ordering +
-- expiry need to be tracked together. If the SMS factor passes but
-- the TOTP one fails twice, we want to reject the whole flow, not
-- silently keep the SMS pass while the customer retries TOTP.

CREATE TABLE IF NOT EXISTS step_up_flows (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The action this flow is authorizing. Audit-loggable string.
    purpose         TEXT NOT NULL,
    -- The contact / user the flow is for.
    subject_id      TEXT NOT NULL,
    -- Factor list (ordered) — array of strings:
    --   "OTP_SMS:<identifier>", "OTP_EMAIL:<identifier>", "TOTP:<userIdentifier>", "MAGIC_LINK:<email>"
    factors_required TEXT[] NOT NULL,
    factors_completed TEXT[] NOT NULL DEFAULT '{}',
    factors_failed   TEXT[] NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING','APPROVED','REJECTED','EXPIRED')),
    -- TTL — the whole flow must complete within `expires_at`.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Caller-supplied callback URL fired with the final verdict.
    callback_url    TEXT,
    callback_secret TEXT,                                 -- HMAC for the callback
    -- Free-form metadata the caller passed in (e.g., "transferAmount: 50000").
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS step_up_flows_project_status_idx
    ON step_up_flows (project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS step_up_flows_expiring_idx
    ON step_up_flows (expires_at)
    WHERE status = 'PENDING';
-- STIR/SHAKEN attestation certificates per phone number
CREATE TABLE IF NOT EXISTS stir_shaken_certificates (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL,
  number_id         UUID NOT NULL,
  attestation_level TEXT NOT NULL,
  origination_id    TEXT,
  cert_url          TEXT,
  cert_fingerprint  TEXT,
  provider          TEXT NOT NULL DEFAULT 'TRANSNEXUS',
  status            TEXT NOT NULL DEFAULT 'PENDING',
  issued_at         TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  revocation_reason TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ss_cert_attest_ck CHECK (attestation_level IN ('A','B','C')),
  CONSTRAINT ss_cert_status_ck CHECK (status IN ('PENDING','ACTIVE','REVOKED','EXPIRED')),
  CONSTRAINT ss_cert_provider_ck CHECK (provider IN ('TRANSNEXUS','NEUSTAR','ICONECTIV','INTERNAL'))
);
CREATE INDEX IF NOT EXISTS ss_certs_tenant_idx ON stir_shaken_certificates(tenant_id);
CREATE INDEX IF NOT EXISTS ss_certs_number_idx ON stir_shaken_certificates(number_id);
CREATE UNIQUE INDEX IF NOT EXISTS ss_certs_number_active_ux
  ON stir_shaken_certificates(number_id) WHERE status = 'ACTIVE';

-- CNAM (Caller Name) registrations
CREATE TABLE IF NOT EXISTS cnam_registrations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  number_id        UUID NOT NULL,
  display_name     TEXT NOT NULL,
  provider         TEXT NOT NULL DEFAULT 'TRANSNEXUS',
  status           TEXT NOT NULL DEFAULT 'PENDING',
  submitted_at     TIMESTAMPTZ,
  activated_at     TIMESTAMPTZ,
  rejection_reason TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cnam_status_ck   CHECK (status   IN ('PENDING','ACTIVE','REJECTED','CANCELLED')),
  CONSTRAINT cnam_provider_ck CHECK (provider IN ('TRANSNEXUS','BANDWIDTH','NEUSTAR'))
);
CREATE INDEX IF NOT EXISTS cnam_tenant_idx ON cnam_registrations(tenant_id);
CREATE INDEX IF NOT EXISTS cnam_number_idx ON cnam_registrations(number_id);

-- FCC robocall mitigation program certification
CREATE TABLE IF NOT EXISTS robocall_mitigation_registrations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL,
  company_name        TEXT NOT NULL,
  fcc_filer_id        TEXT,
  mitigation_program  TEXT NOT NULL,
  certification_text  TEXT NOT NULL,
  certified_at        TIMESTAMPTZ,
  status              TEXT NOT NULL DEFAULT 'PENDING',
  expires_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rmr_status_ck CHECK (status IN ('PENDING','CERTIFIED','EXPIRED','WITHDRAWN'))
);
CREATE INDEX IF NOT EXISTS rmr_tenant_idx ON robocall_mitigation_registrations(tenant_id);

-- Per-call PASSporT token audit log (hash only, never raw token)
CREATE TABLE IF NOT EXISTS stir_shaken_token_log (
  id           UUID DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  message_id   UUID,
  call_id      TEXT,
  from_number  TEXT NOT NULL,
  to_number    TEXT NOT NULL,
  attestation  TEXT NOT NULL,
  token_hash   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ss_log_attest_ck CHECK (attestation IN ('A','B','C')),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS stir_shaken_token_log_default PARTITION OF stir_shaken_token_log DEFAULT;
CREATE INDEX IF NOT EXISTS ss_token_log_tenant_idx ON stir_shaken_token_log(tenant_id, created_at);
-- Auto-generated seed file for stir_shaken_token_log

CREATE TABLE IF NOT EXISTS stir_shaken_token_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  message_id UUID,
  call_id UUID,
  from_number TEXT NOT NULL,
  to_number TEXT NOT NULL,
  attestation VARCHAR(1) NOT NULL,
  token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stir_shaken_token_log_tenant_created_idx ON stir_shaken_token_log (tenant_id, created_at DESC);
-- Per-tenant stream topics + SASL credentials for the KoP bridge.
--
-- A "topic" is the customer-facing event stream a tenant subscribes to
-- with their existing Kafka client (through KoP) or Pulsar binary
-- protocol. Production wires these to actual Pulsar topics; the row
-- here is the tenant-facing metadata + audit anchor.

CREATE TABLE stream_topics (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  topic         TEXT         NOT NULL,         -- pulsar topic URL
  display_name  VARCHAR(120) NOT NULL,
  retention_ms  BIGINT       NOT NULL DEFAULT 604800000,  -- 7 days
  backlog       BIGINT       NOT NULL DEFAULT 0,
  subscriptions TEXT[]       NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ,
  UNIQUE (tenant_id, topic)
);

CREATE INDEX ix_stream_topics_tenant
  ON stream_topics (tenant_id) WHERE deleted_at IS NULL;

-- SASL/PLAIN credentials for KoP. Username is server-generated; we keep
-- only a hash of the password so the secret is shown to the operator
-- exactly once at creation time.
CREATE TABLE stream_credentials (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  label         VARCHAR(120) NOT NULL,
  username      VARCHAR(80)  NOT NULL UNIQUE,
  password_hash TEXT         NOT NULL,
  namespaces    TEXT[]       NOT NULL DEFAULT '{}',
  enabled       BOOLEAN      NOT NULL DEFAULT TRUE,
  last_used_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);

CREATE INDEX ix_stream_credentials_tenant
  ON stream_credentials (tenant_id) WHERE deleted_at IS NULL;
-- Project-level channel suppression / opt-out registry.
-- Distinct from email_suppression_entries (which is bounce-handler's email-
-- only table). This table covers every channel and drives the dispatcher
-- pre-send check (Redis-cached; hot path never blocks on Postgres).

CREATE TABLE IF NOT EXISTS suppression_entries (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL,
  project_id    UUID          NOT NULL,
  channel       VARCHAR(20)   NOT NULL
                              CHECK (channel IN
                                ('EMAIL','SMS','WHATSAPP','PUSH','VOICE',
                                 'RCS','IN_APP')),
  identifier    VARCHAR(320)  NOT NULL,   -- email / E.164 / push-token
  reason        VARCHAR(20)   NOT NULL
                              CHECK (reason IN
                                ('MANUAL','OPT_OUT','BOUNCE','COMPLAINT',
                                 'INVALID','COMPLIANCE')),
  note          VARCHAR(280),
  source        VARCHAR(60),              -- 'api' | 'csv-import' | 'opt-out-webhook'
  suppressed_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ,
  removed_at    TIMESTAMPTZ,
  removed_by    VARCHAR(60)
);

-- Unique active entry per identifier+channel per project
CREATE UNIQUE INDEX IF NOT EXISTS suppression_active_unique
  ON suppression_entries (tenant_id, project_id, channel, lower(identifier))
  WHERE removed_at IS NULL;

CREATE INDEX IF NOT EXISTS suppression_entries_tenant_proj_channel_idx ON suppression_entries (tenant_id, project_id, channel, suppressed_at DESC);
CREATE INDEX IF NOT EXISTS suppression_entries_tenant_proj_idx ON suppression_entries (tenant_id, project_id, suppressed_at DESC);
-- Expired entries lookup for sweep
CREATE INDEX IF NOT EXISTS suppression_entries_expires_at_idx ON suppression_entries (expires_at)
  WHERE expires_at IS NOT NULL AND removed_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS suppression_bulk_imports (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID        NOT NULL,
  project_id       UUID        NOT NULL,
  channel          VARCHAR(20) NOT NULL,
  reason           VARCHAR(20) NOT NULL,
  s3_key           TEXT        NOT NULL,
  row_count        INT,
  suppressed_count INT         NOT NULL DEFAULT 0,
  skipped_count    INT         NOT NULL DEFAULT 0,
  status           VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                               CHECK (status IN ('PENDING','PROCESSING','DONE','FAILED')),
  error_message    TEXT,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS suppression_bulk_imports_status_created_idx ON suppression_bulk_imports (status, created_at)
  WHERE status IN ('PENDING','PROCESSING');
-- CSAT / NPS surveys.
--
-- A survey rule fires after a conversation event matches a trigger
-- (e.g., "conversation closed by agent"). The dispatcher sends the
-- survey via the recipient's preferred channel; the recipient's
-- response lands at /v1/surveys/respond and persists here.
--
-- Two tables:
--   • survey_definitions — the rule + the question text + the scale.
--   • survey_responses   — one row per recipient response, joined back
--                          to the conversation that triggered it.

CREATE TABLE IF NOT EXISTS survey_definitions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('CSAT', 'NPS', 'CES', 'CUSTOM')),
    -- Triggering: when does the survey fire?
    trigger_event   TEXT NOT NULL DEFAULT 'conversation.resolved'
                    CHECK (trigger_event IN ('conversation.resolved','message.delivered','agent.run.completed','manual')),
    -- Per-recipient throttle so we don't survey the same person every chat.
    cooldown_days   INT NOT NULL DEFAULT 30,
    -- Channel preference: pick the contact's most-used channel, or pin one.
    pinned_channel  TEXT,
    -- Question + scale.
    question        TEXT NOT NULL,
    scale_low       INT NOT NULL DEFAULT 1,
    scale_high      INT NOT NULL DEFAULT 5,
    scale_low_label TEXT NOT NULL DEFAULT 'Very poor',
    scale_high_label TEXT NOT NULL DEFAULT 'Excellent',
    follow_up       TEXT,                   -- "Tell us more" prompt for low scores
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS survey_definitions_project_event_idx
    ON survey_definitions (project_id, trigger_event, enabled);

CREATE TABLE IF NOT EXISTS survey_responses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    survey_id       UUID NOT NULL REFERENCES survey_definitions(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID,
    contact_id      UUID,
    -- The numeric answer (CSAT 1-5, NPS 0-10, CES 1-7).
    score           INT NOT NULL,
    -- Optional free-text follow-up.
    comment         TEXT,
    -- Sent_at lets us compute response time for the dashboard.
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at    TIMESTAMPTZ,
    -- Token used in the recipient's link (one-shot).
    response_token  TEXT NOT NULL UNIQUE,
    -- Channel the survey actually went out on.
    channel         TEXT NOT NULL,
    metadata_json   JSONB
);

CREATE INDEX IF NOT EXISTS survey_responses_survey_idx
    ON survey_responses (survey_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS survey_responses_conversation_idx
    ON survey_responses (conversation_id);
CREATE INDEX IF NOT EXISTS survey_responses_contact_recent_idx
    ON survey_responses (project_id, contact_id, sent_at DESC);
-- 10DLC TCR (The Campaign Registry) brand + campaign registration.
--
-- US carriers (AT&T, T-Mobile, Verizon) require A2P 10DLC messages to be
-- sent from numbers registered under a brand + campaign pair vetted by TCR.
-- Unregistered traffic is filtered, throttled, or blocked outright. This
-- table tracks our customers' brand/campaign submissions and their TCR
-- approval state so dispatchers can refuse to send for not-yet-approved
-- campaigns.
--
-- Workflow:
--   1. Tenant submits brand info via dashboard → row inserted, status PENDING.
--   2. Background poller calls TCR API, advances status (VETTED|REJECTED|
--      SUSPENDED) and stores the brand_id assigned by TCR.
--   3. Tenant submits campaign(s) under brand → campaign rows inserted.
--   4. Poller advances campaign state and DCA submissions per carrier.
--   5. SMS dispatcher checks campaign status before sending; rejects with
--      a clear error code if campaign not VETTED on the destination carrier.

CREATE TABLE IF NOT EXISTS tcr_brands (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    -- TCR-assigned brand id once vetting completes (BNNNNNN).
    tcr_brand_id        TEXT UNIQUE,
    legal_name          TEXT NOT NULL,
    brand_name          TEXT NOT NULL,
    entity_type         TEXT NOT NULL CHECK (entity_type IN
        ('PUBLIC_PROFIT','PRIVATE_PROFIT','NON_PROFIT','GOVERNMENT','SOLE_PROP')),
    ein                 TEXT,           -- tax id; null for sole-prop
    country             TEXT NOT NULL DEFAULT 'US',
    vertical            TEXT,           -- 'TECHNOLOGY','RETAIL', etc.
    website             TEXT,
    contact_email       TEXT NOT NULL,
    contact_phone       TEXT,
    -- 'PENDING' | 'VETTED' | 'UNVERIFIED' | 'REJECTED' | 'SUSPENDED'
    status              TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','VETTED','UNVERIFIED','REJECTED','SUSPENDED')),
    -- 'STANDARD' | 'ENHANCED' (the latter unlocks higher throughput tiers).
    vetting_class       TEXT NOT NULL DEFAULT 'STANDARD',
    vetting_score       INTEGER,        -- 0-100 from TCR
    rejection_reason    TEXT,
    submitted_at        TIMESTAMPTZ,
    vetted_at           TIMESTAMPTZ,
    last_polled_at      TIMESTAMPTZ,
    metadata_json       JSONB NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tcr_brands_tenant_idx
    ON tcr_brands (tenant_id, status);

CREATE TABLE IF NOT EXISTS tcr_campaigns (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    brand_id            UUID NOT NULL REFERENCES tcr_brands(id) ON DELETE CASCADE,
    -- TCR-assigned campaign id (CNNNNNN) once vetting completes.
    tcr_campaign_id     TEXT UNIQUE,
    use_case            TEXT NOT NULL CHECK (use_case IN
        ('MARKETING','MIXED','LOW_VOLUME','2FA','ACCOUNT_NOTIFICATION',
         'CUSTOMER_CARE','DELIVERY_NOTIFICATION','FRAUD_ALERT','HIGHER_EDUCATION',
         'POLITICAL','POLLING_VOTING','PUBLIC_SERVICE','SECURITY_ALERT','CHARITY')),
    sub_use_cases       TEXT[] NOT NULL DEFAULT '{}',
    description         TEXT NOT NULL,
    sample_messages     TEXT[] NOT NULL DEFAULT '{}',
    -- Opt-in flow disclosure required by TCR.
    opt_in_message      TEXT,
    opt_in_keywords     TEXT[] NOT NULL DEFAULT '{}',
    opt_out_message     TEXT,
    opt_out_keywords    TEXT[] NOT NULL DEFAULT ARRAY['STOP','UNSUBSCRIBE','QUIT','END','CANCEL'],
    help_message        TEXT,
    help_keywords       TEXT[] NOT NULL DEFAULT ARRAY['HELP','INFO'],
    embedded_link       BOOLEAN NOT NULL DEFAULT FALSE,
    embedded_phone      BOOLEAN NOT NULL DEFAULT FALSE,
    affiliate_marketing BOOLEAN NOT NULL DEFAULT FALSE,
    age_gated           BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'PENDING' | 'ACTIVE' | 'EXPIRED' | 'REJECTED' | 'SUSPENDED'
    status              TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','ACTIVE','EXPIRED','REJECTED','SUSPENDED')),
    -- DCA (Direct Connect Aggregator) approval per carrier (AT&T, T-Mobile, etc.)
    dca_status_json     JSONB NOT NULL DEFAULT '{}',
    throughput_tier     TEXT,           -- 'T1'|'T2'|'T3'|'T4' from TCR
    rejection_reason    TEXT,
    submitted_at        TIMESTAMPTZ,
    activated_at        TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ,
    last_polled_at      TIMESTAMPTZ,
    metadata_json       JSONB NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tcr_campaigns_brand_idx
    ON tcr_campaigns (brand_id, status);
CREATE INDEX IF NOT EXISTS tcr_campaigns_poll_idx
    ON tcr_campaigns (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','ACTIVE');

-- Mapping: which phone numbers belong to which campaign. SMS dispatcher
-- joins on this to gate sends. A number can serve exactly one campaign at
-- a time (TCR rule).
CREATE TABLE IF NOT EXISTS tcr_campaign_numbers (
    campaign_id     UUID NOT NULL REFERENCES tcr_campaigns(id) ON DELETE CASCADE,
    sender_id       UUID NOT NULL,
    assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (campaign_id, sender_id),
    UNIQUE (sender_id)
);
-- Team management: tenant members, roles, skill groups, and working hours.
-- The TenantMember row is the join between a User and a Tenant; Role
-- controls what the member can do (RBAC). Teams are named groups of
-- agents for conversation routing.

CREATE TABLE users (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email           VARCHAR(320)  UNIQUE NOT NULL,
  email_verified  BOOLEAN       NOT NULL DEFAULT FALSE,
  full_name       VARCHAR(200),
  avatar_url      TEXT,
  locale          VARCHAR(10),
  timezone        VARCHAR(60),
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON users (lower(email));

-- ------------------------------------------------------------------ --

CREATE TABLE tenant_members (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role        VARCHAR(20) NOT NULL
              CHECK (role IN
                ('SUPERADMIN','ADMIN','DEVELOPER','OPERATOR','VIEWER','BILLING')),
  accepted_at TIMESTAMPTZ,               -- NULL = pending invite
  last_active_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX ON tenant_members (tenant_id, role);
CREATE INDEX ON tenant_members (user_id);
-- Pending invite sweep
CREATE INDEX ON tenant_members (tenant_id) WHERE accepted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE agent_teams (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID          NOT NULL,
  project_id  UUID          NOT NULL,
  name        VARCHAR(80)   NOT NULL,
  description VARCHAR(280),
  timezone    VARCHAR(60),
  is_default  BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX agent_teams_default_unique
  ON agent_teams (tenant_id, project_id)
  WHERE is_default AND deleted_at IS NULL;

CREATE INDEX ON agent_teams (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE agent_team_members (
  team_id    UUID        NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id)        ON DELETE RESTRICT,
  role       VARCHAR(20) NOT NULL DEFAULT 'MEMBER'
             CHECK (role IN ('LEAD','MEMBER')),
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);

CREATE INDEX ON agent_team_members (user_id);

-- ------------------------------------------------------------------ --
-- Custom role permissions (future RBAC expansion beyond fixed roles).

CREATE TABLE custom_role_permissions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  role_name   VARCHAR(40) NOT NULL,
  resource    VARCHAR(60) NOT NULL,
  action      VARCHAR(20) NOT NULL
              CHECK (action IN ('create','read','update','delete','execute')),
  is_granted  BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, role_name, resource, action)
);

CREATE INDEX ON custom_role_permissions (tenant_id, role_name);
-- Email template blocks — reusable snippets / partials.
--
-- Tenants quickly grow tired of pasting the same footer/header/CTA across
-- dozens of templates. A "block" is a named, versioned fragment that any
-- template can include via `{{> blockName }}` (Handlebars partial syntax).
-- When the block changes, every template that references it picks up the
-- new content on the next render — no per-template edit needed.
--
-- Versioning: we keep all historical versions because compliance demands
-- "show me exactly the email we sent to user X on date Y" — and that
-- requires reconstructing the block content as it was at send time, not
-- as it is today. The send-side renderer pins the version id used into
-- the message audit row.
--
-- Visibility scope: a block is owned by (tenant, project) but can be
-- marked `shared_across_projects=TRUE` to be reusable across every
-- project under the same tenant.

CREATE TABLE IF NOT EXISTS template_blocks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Slug used in `{{> name }}`. Must be a valid identifier.
    name            TEXT NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{1,63}$'),
    description     TEXT,
    -- Block category: HTML for email, PLAIN for SMS, MIXED for both.
    kind            TEXT NOT NULL DEFAULT 'HTML'
        CHECK (kind IN ('HTML','PLAIN','MJML','MIXED')),
    -- Current published version id; NULL until first publish.
    published_version_id UUID,
    -- If TRUE, every project under the same tenant can `{{> ... }}` this.
    shared_across_projects BOOLEAN NOT NULL DEFAULT FALSE,
    tags            TEXT[] NOT NULL DEFAULT '{}',
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Per-tenant uniqueness on slug+project (NULL project = tenant-wide block).
    UNIQUE (tenant_id, project_id, name)
);
CREATE INDEX IF NOT EXISTS template_blocks_shared_idx
    ON template_blocks (tenant_id)
    WHERE shared_across_projects = TRUE;

CREATE TABLE IF NOT EXISTS template_block_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    block_id        UUID NOT NULL REFERENCES template_blocks(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    -- 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
    -- Block body. For HTML: <div>…{{contactName}}…</div>. For MJML:
    -- <mj-section>…</mj-section>. For PLAIN: just text with {{vars}}.
    body            TEXT NOT NULL,
    -- Variables this block expects (used by template editor for autocomplete
    -- and by render-side preflight to warn on undefined vars).
    variables       JSONB NOT NULL DEFAULT '[]',
    -- Optional sample data for preview rendering.
    sample_data     JSONB NOT NULL DEFAULT '{}',
    notes           TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at    TIMESTAMPTZ,
    UNIQUE (block_id, version)
);
CREATE INDEX IF NOT EXISTS template_block_versions_pub_idx
    ON template_block_versions (block_id, status, version DESC);

-- Track which messages used which block version. Lets us answer "show me
-- every email that ever rendered footer-v3" — required for incident
-- response (e.g. broken unsubscribe link in v3).
CREATE TABLE IF NOT EXISTS template_block_usages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    block_version_id UUID NOT NULL REFERENCES template_block_versions(id) ON DELETE CASCADE,
    template_id     UUID,
    message_id      UUID,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS template_block_usages_version_idx
    ON template_block_usages (block_version_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS template_block_usages_template_idx
    ON template_block_usages (template_id, recorded_at DESC);
-- Template A/B test storage.
--
-- One experiment per template. Each experiment has N arms (template
-- versions) with weights summing to 100. The dispatcher's render path
-- consults the experiment when a template is sent + buckets by a
-- per-recipient stable hash so the same contact sees the same arm.
--
-- We deliberately keep the schema small: arms reference existing
-- TemplateVersion rows, so versioning + rollback flow through the
-- regular template editor. The experiment's `winnerVersionId` is set
-- by the analyzer once a Bayesian probability threshold is met.
--
-- Idempotent — safe to re-run during dev resets.

CREATE TABLE IF NOT EXISTS template_experiments (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID         NOT NULL,
  project_id         UUID         NOT NULL,
  template_id        UUID         NOT NULL UNIQUE,
  status             TEXT         NOT NULL DEFAULT 'DRAFT',  -- DRAFT | RUNNING | PAUSED | DECIDED | ARCHIVED
  goal_metric        TEXT         NOT NULL DEFAULT 'DELIVERED', -- DELIVERED | READ | CLICKED | replied
  min_samples_per_arm INTEGER     NOT NULL DEFAULT 200,
  winner_threshold   REAL         NOT NULL DEFAULT 0.95,     -- P(arm best) ≥ this → declared winner
  started_at         TIMESTAMPTZ,
  decided_at         TIMESTAMPTZ,
  winner_version_id  UUID,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS template_experiments_status_idx ON template_experiments(status)
  WHERE status IN ('RUNNING', 'PAUSED');

CREATE TABLE IF NOT EXISTS template_experiment_arms (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_id   UUID         NOT NULL REFERENCES template_experiments(id) ON DELETE CASCADE,
  version_id      UUID         NOT NULL,
  label           TEXT         NOT NULL,           -- "control", "B", "C" — operator-assigned
  weight          INTEGER      NOT NULL,           -- 0..100, sum across arms = 100
  -- Counters maintained by the analyzer cron (incremental updates from the
  -- com0.events.message.v1 stream). Storing them denormalized so the
  -- dashboard's experiment view doesn't replay the event log on every render.
  sent_count      BIGINT       NOT NULL DEFAULT 0,
  delivered_count BIGINT       NOT NULL DEFAULT 0,
  read_count      BIGINT       NOT NULL DEFAULT 0,
  clicked_count   BIGINT       NOT NULL DEFAULT 0,
  failed_count    BIGINT       NOT NULL DEFAULT 0,
  -- Bayesian posterior — recomputed on each rollup. Beta(α, β) with α =
  -- successes + 1, β = failures + 1 (uniform prior). The "probability of
  -- being best" comparison happens in the analyzer; we store the latest
  -- value here so the dashboard renders without re-doing the math.
  prob_best       REAL         NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT template_experiment_arms_unique UNIQUE (experiment_id, version_id),
  CONSTRAINT template_experiment_arms_label_unique UNIQUE (experiment_id, label),
  CONSTRAINT template_experiment_arms_weight_check CHECK (weight BETWEEN 0 AND 100)
);

CREATE INDEX IF NOT EXISTS template_experiment_arms_exp_idx
  ON template_experiment_arms(experiment_id);
-- Tenant clones (production → staging with PII redaction).
--
-- Engineering teams routinely want a working copy of production data
-- in staging — without ever shipping a real customer's email/phone
-- into a non-prod environment. This table tracks each clone request:
-- what was sourced, what was redacted, and where the destination
-- lives.
--
-- The actual copy runs on a separate worker that:
--   1. Snapshots the source tenant's tables (Postgres COPY).
--   2. Replaces every PII column with deterministic stand-ins
--      (redactEmail("alice@example.com") → "user-3a7b@example.test").
--   3. Restores into the destination tenant id.
--
-- Determinism matters because devs need to re-find the same fake
-- contact across a re-clone. We use HMAC(tenantSourceId || real_pii)
-- as the seed.

CREATE TABLE IF NOT EXISTS tenant_clones (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    destination_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    requested_by    UUID NOT NULL,
    -- What gets copied. "FULL" includes everything except secrets;
    -- "MESSAGES_ONLY" copies messages + conversations for replay tests.
    scope           TEXT NOT NULL DEFAULT 'FULL'
                    CHECK (scope IN ('FULL','MESSAGES_ONLY','CONFIG_ONLY')),
    -- Redaction profile. STRICT replaces every PII field; LIGHT keeps
    -- non-identifying fields (timestamps, IDs) in the clear.
    redaction       TEXT NOT NULL DEFAULT 'STRICT'
                    CHECK (redaction IN ('STRICT','LIGHT')),
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED')),
    -- Copied + redacted row counts per table, for the dashboard view.
    summary_json    JSONB,
    error_message   TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- Source tenants commonly want a kill-switch in case the dest
    -- environment was compromised; the source can revoke any future
    -- access to this clone.
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID
);

CREATE INDEX IF NOT EXISTS tenant_clones_source_idx
    ON tenant_clones (source_tenant_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS tenant_clones_running_idx
    ON tenant_clones (status, queued_at)
    WHERE status IN ('QUEUED','RUNNING');
-- Tenant-wide data exports.
--
-- A tenant export is a full snapshot of every record we hold for a
-- tenant — projects, contacts, messages, audit log, billing — packaged
-- as a tarball in S3 with a JSON manifest. Customers download these
-- for disaster-recovery proof + as part of off-boarding.
--
-- Generation runs on a worker because a 10M-message tenant takes
-- minutes to dump. The row tracks lifecycle so the dashboard can
-- render progress.

CREATE TABLE IF NOT EXISTS tenant_exports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    requested_by    UUID NOT NULL,
    -- Optional projectId scope; null = full tenant.
    project_scope   UUID,
    -- "FULL" copies every collection. "PII_ONLY" copies just contacts +
    -- messages — minimal footprint for DSR-driven exports.
    scope           TEXT NOT NULL DEFAULT 'FULL'
                    CHECK (scope IN ('FULL','PII_ONLY','BILLING_ONLY','AUDIT_ONLY')),
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','EXPIRED')),
    -- Collections present in the bundle, with row counts. Populated by
    -- the worker as each section drains.
    manifest_json   JSONB,
    -- Where the bundle landed.
    s3_bucket       TEXT,
    s3_key          TEXT,
    bytes_total     BIGINT,
    sha256          TEXT,
    -- Bundles auto-expire after 7 days for safety; the worker removes
    -- the underlying S3 object on expiry.
    expires_at      TIMESTAMPTZ,
    error_message   TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS tenant_exports_tenant_idx
    ON tenant_exports (tenant_id, queued_at DESC);
CREATE INDEX IF NOT EXISTS tenant_exports_active_idx
    ON tenant_exports (status, queued_at)
    WHERE status IN ('QUEUED','RUNNING');
-- Tenants (organizations): the top-level root of the multi-tenant
-- hierarchy. Every project, channel, member, and message is ultimately
-- scoped under one tenant. The plan field gates feature availability;
-- compliance flags (hipaa_enabled, pci_scope) unlock isolation paths.

CREATE TABLE tenants (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  VARCHAR(200)  NOT NULL,
  slug                  VARCHAR(63)   NOT NULL UNIQUE,
  status                VARCHAR(12)   NOT NULL DEFAULT 'ACTIVE'
                                      CHECK (status IN ('ACTIVE','SUSPENDED','DELETED')),
  region                VARCHAR(20)   NOT NULL DEFAULT 'us-east-1',
  plan                  VARCHAR(20)   NOT NULL DEFAULT 'FREE'
                                      CHECK (plan IN
                                        ('FREE','STARTER','GROWTH','BUSINESS','ENTERPRISE')),
  hipaa_enabled         BOOLEAN       NOT NULL DEFAULT FALSE,
  pci_scope             BOOLEAN       NOT NULL DEFAULT FALSE,
  data_residency        VARCHAR(8)    NOT NULL DEFAULT 'us'
                                      CHECK (data_residency IN ('us','eu','in','ap')),
  -- Billing customer IDs; Stripe for global, Razorpay for India.
  stripe_customer_id    VARCHAR(60),
  razorpay_customer_id  VARCHAR(60),
  -- Max projects allowed at this plan; NULL = unlimited.
  max_projects          INT,
  metadata_json         JSONB,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ
);

CREATE INDEX ON tenants (status)   WHERE deleted_at IS NULL;
CREATE INDEX ON tenants (slug)     WHERE deleted_at IS NULL;
CREATE INDEX ON tenants (region)   WHERE deleted_at IS NULL;
-- Billing look-up
CREATE INDEX ON tenants (stripe_customer_id)   WHERE stripe_customer_id   IS NOT NULL;
CREATE INDEX ON tenants (razorpay_customer_id) WHERE razorpay_customer_id IS NOT NULL;
-- Trial-to-paid conversion tracking.
--
-- Sales + finance need to model the full funnel: signup → trial start →
-- trial activity → upgrade or expire. The billing module already owns
-- subscriptions; this module captures the trial-specific journey + the
-- conversion events the growth team optimizes against.
--
-- Tables:
--   trial_episodes   — one row per trial period (a tenant may have
--                      multiple if they re-trialed after expiry).
--   trial_activities — per-episode counters that drive the "is this
--                      trial healthy?" view (messages sent, agents
--                      configured, webhooks wired, etc).
--   trial_offers     — promo offers extended to a tenant (extra days,
--                      discount, custom-credit) with acceptance state.

CREATE TABLE IF NOT EXISTS trial_episodes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    plan_tier       TEXT NOT NULL,              -- 'STARTER','GROWTH','BUSINESS'
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    -- 'ACTIVE' | 'CONVERTED' (upgraded to paid) | 'EXPIRED' (timed out
    -- without upgrade) | 'CANCELLED' (tenant explicitly ended early).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','CONVERTED','EXPIRED','CANCELLED')),
    -- Snapshot of who started this trial (often a separate field from
    -- the tenant creator — Sales reps grant trials too).
    started_by      UUID,
    -- Set on CONVERTED. The subscription that took over from this trial.
    conversion_subscription_id UUID,
    conversion_revenue_cents BIGINT,
    converted_at    TIMESTAMPTZ,
    ended_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS trial_episodes_tenant_idx
    ON trial_episodes (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS trial_episodes_state_idx
    ON trial_episodes (state, expires_at) WHERE state = 'ACTIVE';

CREATE TABLE IF NOT EXISTS trial_activities (
    episode_id      UUID PRIMARY KEY REFERENCES trial_episodes(id) ON DELETE CASCADE,
    messages_sent   INTEGER NOT NULL DEFAULT 0,
    api_calls       INTEGER NOT NULL DEFAULT 0,
    agents_configured INTEGER NOT NULL DEFAULT 0,
    webhooks_wired  INTEGER NOT NULL DEFAULT 0,
    team_invited    BOOLEAN NOT NULL DEFAULT FALSE,
    payment_method_added BOOLEAN NOT NULL DEFAULT FALSE,
    -- 0..100 health computed from the counters above. Drives the
    -- "this trial is likely to convert" leaderboard the sales team
    -- consults daily.
    health_score    SMALLINT NOT NULL DEFAULT 0,
    last_activity_at TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trial_offers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id      UUID NOT NULL REFERENCES trial_episodes(id) ON DELETE CASCADE,
    -- 'EXTEND' (more trial days), 'DISCOUNT' (% off first invoice),
    -- 'CREDIT' (USD credit), 'WAIVE_FEE' (skip a one-time fee).
    kind            TEXT NOT NULL CHECK (kind IN ('EXTEND','DISCOUNT','CREDIT','WAIVE_FEE')),
    -- For EXTEND: days. For DISCOUNT: percentage 1..100. For CREDIT:
    -- cents. For WAIVE_FEE: encoded fee identifier.
    value           INTEGER NOT NULL,
    reason          TEXT,
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACCEPTED','DECLINED','EXPIRED')),
    expires_at      TIMESTAMPTZ,
    offered_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at      TIMESTAMPTZ,
    offered_by      UUID
);

CREATE INDEX IF NOT EXISTS trial_offers_episode_idx
    ON trial_offers (episode_id, offered_at DESC);
-- Two-factor authentication enrollment.
--
-- `step-up-auth` issues per-action challenges; this module owns the
-- enrollment of factors themselves. Each user can register multiple
-- factors:
--   • TOTP (RFC 6238) — most common second factor.
--   • WebAuthn — phishing-resistant; passkey-class.
--   • RECOVERY_CODES — one-shot fallback if the primary factor is lost.
--
-- We persist only secret-hashes / public-key blobs; the cleartext TOTP
-- secret is returned ONCE at enrollment time so the user can scan the
-- QR code, and never persisted in plaintext.

CREATE TABLE IF NOT EXISTS two_factor_enrollments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('TOTP','WEBAUTHN','RECOVERY_CODES')),
    -- User-facing label. Multiple enrollments per user; "iPhone 16",
    -- "YubiKey-5C", etc.
    label           TEXT NOT NULL,
    -- For TOTP: SHA-256 of the secret. We don't need to recover the
    -- cleartext after enrollment — verification recomputes the time-
    -- based code from a separate Redis-cached copy.
    -- For WEBAUTHN: the credential's public key + counter blob.
    -- For RECOVERY_CODES: this row exists; codes live in
    --   two_factor_recovery_codes.
    credential_blob BYTEA,
    -- Per-credential metadata (TOTP: digits/period; WEBAUTHN: aaguid).
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    -- 'PENDING' (created, awaiting first verify) | 'ACTIVE' | 'REVOKED'.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACTIVE','REVOKED')),
    last_used_at    TIMESTAMPTZ,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    -- Once an enrollment is REVOKED we keep the row for audit but it
    -- can't be re-activated. New enrollment = new row.
    revoked_at      TIMESTAMPTZ,
    revocation_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    activated_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS two_factor_enrollments_user_idx
    ON two_factor_enrollments (user_id, state);

-- Recovery codes — one row per code. Each code burns on use.
CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    enrollment_id   UUID NOT NULL REFERENCES two_factor_enrollments(id) ON DELETE CASCADE,
    code_hash       TEXT NOT NULL,
    used_at         TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS two_factor_recovery_codes_enrollment_idx
    ON two_factor_recovery_codes (enrollment_id, used_at);
-- Usage threshold alerts.
--
-- Operators configure soft-alert and hard-cutoff thresholds on any
-- metered dimension (messages_sent, sms_segments, email_sends, voice_minutes,
-- api_calls, cost_usd, etc.). When actual usage crosses a threshold we:
--
--   SOFT  — fire all configured notification targets (webhook, email, Slack)
--           and record a triggered_at. No send is blocked.
--   HARD  — block further sends on that dimension + notify. Can be set to
--           auto-reset at the start of the next billing period.
--
-- This is separate from the per-project Budget model (which enforces a
-- total spend ceiling in USD). Usage alerts are more granular: you can
-- alert when you've sent 80% of your monthly SMS quota without having a
-- hard budget in USD.

CREATE TABLE IF NOT EXISTS usage_alerts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- The metric to watch. Corresponds to usage_records.metric.
    metric          TEXT NOT NULL,
    -- 'SOFT' fires notifications; 'HARD' blocks sends.
    alert_type      TEXT NOT NULL CHECK (alert_type IN ('SOFT','HARD')),
    threshold       NUMERIC NOT NULL,
    -- 'ABSOLUTE' (raw count) or 'PERCENT' (% of plan allowance for this metric).
    threshold_mode  TEXT NOT NULL DEFAULT 'ABSOLUTE'
        CHECK (threshold_mode IN ('ABSOLUTE','PERCENT')),
    -- JSON array of notification targets.
    -- e.g. [{"type":"webhook","url":"..."},{"type":"email","to":"..."},{"type":"slack"}]
    notify_targets  JSONB NOT NULL DEFAULT '[]',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Reset behaviour: 'BILLING_PERIOD' clears triggered_at at period start;
    -- 'MANUAL' stays triggered until operator clears it.
    reset_mode      TEXT NOT NULL DEFAULT 'BILLING_PERIOD'
        CHECK (reset_mode IN ('BILLING_PERIOD','MANUAL')),
    -- Set when the alert fires; cleared on reset.
    triggered_at    TIMESTAMPTZ,
    triggered_value NUMERIC,
    -- Cooldown: don't re-fire within this many minutes after first trigger.
    cooldown_minutes INTEGER NOT NULL DEFAULT 60,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_alerts_tenant_metric_idx
    ON usage_alerts (tenant_id, metric, enabled);
-- Sweep for worker: find alerts that may have just crossed threshold.
CREATE INDEX IF NOT EXISTS usage_alerts_untriggered_idx
    ON usage_alerts (tenant_id, enabled, triggered_at NULLS FIRST);
-- Per-event usage records powering metered billing (Stripe / Razorpay).
-- One row per billable unit: 1 SMS sent, 1 email, 1 voice minute, etc.
-- Partitioned monthly for cheap aggregation queries and retention control.

CREATE TABLE IF NOT EXISTS usage_records (
  id               UUID          DEFAULT gen_random_uuid(),
  tenant_id        UUID          NOT NULL,
  project_id       UUID,
  subscription_id  UUID,
  metric           VARCHAR(80)   NOT NULL,  -- 'sms.outbound' | 'email.outbound' | 'voice.minutes'
  quantity         BIGINT        NOT NULL DEFAULT 1,
  unit             VARCHAR(20)   NOT NULL DEFAULT 'count'
                                 CHECK (unit IN ('count','minute','mb','token')),
  charged_micros_usd BIGINT,               -- provider cost + margin (NULL until settled)
  provider         VARCHAR(40),
  message_id       UUID,
  idempotency_key  VARCHAR(255),
  occurred_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (id)
);

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_idempotency
  ON usage_records (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS usage_records_tenant_occurred_idx ON usage_records (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_tenant_project_metric_idx ON usage_records (tenant_id, project_id, metric, occurred_at DESC);
CREATE INDEX IF NOT EXISTS usage_records_tenant_sub_idx ON usage_records (tenant_id, subscription_id, occurred_at DESC);

-- ------------------------------------------------------------------ --
-- Pre-aggregated totals flushed daily by the usage-aggregator worker.
-- Stripe metered billing accepts one aggregate per billing period; the
-- worker reads this table, calls the Stripe Usage Records API, then
-- stamps stripe_usage_record_id.

CREATE TABLE IF NOT EXISTS usage_aggregates (
  id                      UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID        NOT NULL,
  project_id              UUID,
  subscription_id         UUID,
  metric                  VARCHAR(80) NOT NULL,
  period_start            TIMESTAMPTZ NOT NULL,
  period_end              TIMESTAMPTZ NOT NULL,
  quantity                BIGINT      NOT NULL DEFAULT 0,
  charged_micros_usd      BIGINT      NOT NULL DEFAULT 0,
  stripe_usage_record_id  VARCHAR(255),
  flushed_at              TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, metric, period_start, period_end)
);

CREATE INDEX IF NOT EXISTS usage_aggregates_tenant_sub_period_idx ON usage_aggregates (tenant_id, subscription_id, period_start);
CREATE INDEX IF NOT EXISTS usage_aggregates_flushed_at_idx ON usage_aggregates (flushed_at) WHERE flushed_at IS NULL;
-- Verify API — OTP / magic-link / TOTP storage.
--
-- One row per verification attempt. The code is stored as a salted hash
-- (never plaintext) so a stolen DB dump can't replay codes. Magic links
-- and OTPs share a row; only the `kind` column differs. TOTP secrets
-- are kept in their own row class with `code_hash` populated by the
-- enrollment seed.
--
-- TTL is enforced in code (the API rejects expired rows) and by the
-- background sweeper that drops anything past `expires_at + 24h` so
-- the table doesn't grow forever.

CREATE TABLE IF NOT EXISTS verifications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('OTP_SMS','OTP_EMAIL','OTP_VOICE','MAGIC_LINK','TOTP')),
    channel         TEXT,                                        -- EMAIL | SMS | VOICE — null for TOTP
    identifier      TEXT NOT NULL,                               -- recipient: phone, email, or user-id (TOTP)
    code_hash       TEXT NOT NULL,                               -- HMAC-SHA256(code) under tenant DEK kid
    code_salt       TEXT NOT NULL,
    secret_kid      TEXT,                                        -- key id used for TOTP secret encryption
    status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','EXPIRED','FAILED')),
    attempts        INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5,
    expires_at      TIMESTAMPTZ NOT NULL,
    verified_at     TIMESTAMPTZ,
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS verifications_project_identifier_idx
    ON verifications (project_id, identifier, status, created_at DESC);
CREATE INDEX IF NOT EXISTS verifications_expires_idx
    ON verifications (expires_at)
    WHERE status = 'PENDING';

-- TOTP enrollments — long-lived, distinct from the per-attempt rows above.
CREATE TABLE IF NOT EXISTS verify_totp_enrollments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    user_identifier TEXT NOT NULL,
    secret_cipher   TEXT NOT NULL,                               -- AES-256-GCM(secret) under tenant DEK
    secret_iv       TEXT NOT NULL,
    secret_tag      TEXT NOT NULL,
    secret_kid      TEXT NOT NULL,
    issuer          TEXT NOT NULL DEFAULT 'Com0',
    label           TEXT NOT NULL,
    confirmed_at    TIMESTAMPTZ,
    revoked_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, user_identifier)
);

CREATE INDEX IF NOT EXISTS verify_totp_project_idx
    ON verify_totp_enrollments (project_id, user_identifier)
    WHERE revoked_at IS NULL;
-- Auto-generated seed file for voice_ivr_trace

CREATE TABLE IF NOT EXISTS voice_ivr_trace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  input JSONB,
  output JSONB,
  entered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON voice_ivr_trace (session_id, entered_at);
-- Voice call recordings + transcripts.
--
-- Two artefacts per recorded call:
--
--   • the audio file in S3 (encrypted at rest under the tenant DEK
--     via SSE-C; signed URLs only)
--   • the redacted transcript, stored inline so the dashboard +
--     conversation pane render without a follow-up download
--
-- Redaction is critical: PCI requires that card numbers spoken aloud
-- be muted in the audio AND scrubbed from the transcript. We store
-- both an `audio_redactions` array (timestamp ranges) and a
-- `transcript` field with substitutions like "[REDACTED-PAN]".

CREATE TABLE IF NOT EXISTS voice_recordings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The voice Message row this is the recording for.
    message_id      UUID NOT NULL,
    -- Audio object location.
    s3_bucket       TEXT NOT NULL,
    s3_key          TEXT NOT NULL,
    duration_ms     INT NOT NULL,
    sample_rate_hz  INT NOT NULL DEFAULT 16000,
    -- Did the customer consent? Required for PCI + a few jurisdictions.
    consent_captured BOOLEAN NOT NULL DEFAULT FALSE,
    consent_method  TEXT,                                   -- "DTMF", "VOICE_OPT_IN", "WRITTEN"
    -- Audio redaction ranges as ms offsets — the playback worker mutes
    -- these segments before serving.
    audio_redactions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    transcript_status TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (transcript_status IN ('PENDING','RUNNING','READY','FAILED')),
    transcript      TEXT,
    -- Whisper / Deepgram / etc.
    transcript_provider TEXT,
    -- Per-segment confidence + speaker turns. Null when transcript
    -- isn't ready yet.
    segments_json   JSONB,
    -- PII tokens we found + redacted in the transcript. Useful for the
    -- compliance vault: "we redacted 1 PAN and 2 SSNs from this call".
    redaction_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Retention. We auto-delete after the per-tenant retention window
    -- via a sweeper.
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS voice_recordings_message_idx
    ON voice_recordings (message_id);
CREATE INDEX IF NOT EXISTS voice_recordings_project_idx
    ON voice_recordings (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_recordings_expiring_idx
    ON voice_recordings (expires_at);
-- Active and historical voice call sessions
CREATE TABLE IF NOT EXISTS voice_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  call_sid        TEXT NOT NULL,           -- provider call SID
  direction       TEXT NOT NULL,           -- INBOUND | OUTBOUND
  provider        TEXT NOT NULL,           -- TWILIO | VONAGE | TELNYX | PLIVO
  from_number     TEXT NOT NULL,
  to_number       TEXT NOT NULL,
  sender_id       UUID,                    -- FK to sender_identities
  ivr_flow_id     UUID,                    -- active IVR flow assignment
  status          TEXT NOT NULL DEFAULT 'INITIATED',
  answered_at     TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ,
  duration_sec    INTEGER,
  hangup_cause    TEXT,
  recording_sid   TEXT,
  recording_url   TEXT,
  recording_status TEXT,                   -- NONE | PENDING | COMPLETED | FAILED
  transcription_status TEXT DEFAULT 'NONE',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vs_direction_ck CHECK (direction IN ('INBOUND','OUTBOUND')),
  CONSTRAINT vs_status_ck    CHECK (status IN (
    'INITIATED','RINGING','IN_PROGRESS','ON_HOLD','COMPLETED','FAILED','BUSY','NO_ANSWER','CANCELLED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS voice_sessions_call_sid_ux ON voice_sessions(call_sid);
CREATE INDEX IF NOT EXISTS voice_sessions_project_idx  ON voice_sessions(project_id, created_at);
CREATE INDEX IF NOT EXISTS voice_sessions_status_idx   ON voice_sessions(status) WHERE status IN ('INITIATED','RINGING','IN_PROGRESS','ON_HOLD');

-- Call legs (multi-party / conference / transfer)
CREATE TABLE IF NOT EXISTS voice_call_legs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  leg_sid       TEXT NOT NULL,
  leg_type      TEXT NOT NULL DEFAULT 'PARTICIPANT',  -- PARTICIPANT | TRANSFER | CONFERENCE_BRIDGE
  participant   TEXT NOT NULL,               -- phone number or agent ID
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at       TIMESTAMPTZ,
  duration_sec  INTEGER,
  muted         BOOLEAN NOT NULL DEFAULT false,
  on_hold       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS voice_legs_session_idx ON voice_call_legs(session_id);

-- DTMF input log (for IVR analytics)
CREATE TABLE IF NOT EXISTS voice_dtmf_inputs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  flow_node   TEXT,            -- IVR node that gathered the input
  digits      TEXT NOT NULL,
  gathered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_dtmf_session_idx ON voice_dtmf_inputs(session_id);

-- Per-call quality metrics (MOS, jitter, packet loss)
CREATE TABLE IF NOT EXISTS voice_quality_metrics (
  session_id    UUID PRIMARY KEY REFERENCES voice_sessions(id) ON DELETE CASCADE,
  mos_score     NUMERIC(4,2),
  jitter_ms     NUMERIC(8,2),
  packet_loss_pct NUMERIC(5,2),
  rtt_ms        NUMERIC(8,2),
  codec         TEXT,
  reported_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- IVR node execution trace (full audit trail per session)
CREATE TABLE IF NOT EXISTS voice_ivr_trace (
  id          UUID DEFAULT gen_random_uuid(),
  session_id  UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  node_type   TEXT NOT NULL,    -- play | gather | record | transfer | say | recognize | agent | webhook
  input       JSONB NOT NULL DEFAULT '{}',
  output      JSONB NOT NULL DEFAULT '{}',
  entered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  exited_at   TIMESTAMPTZ,
  PRIMARY KEY (id, entered_at)
) PARTITION BY RANGE (entered_at);
CREATE TABLE IF NOT EXISTS voice_ivr_trace_default PARTITION OF voice_ivr_trace DEFAULT;
CREATE INDEX IF NOT EXISTS voice_ivr_trace_session_idx ON voice_ivr_trace(session_id, entered_at);
-- Voice transcription pipeline.
--
-- `voice-recording` stores call recordings; this module owns the
-- transcripts that come out of running them through speech-to-text.
-- Common reasons to transcribe:
--   • Searchable call history ("find the call where the rep promised
--     a refund").
--   • Quality monitoring (sample N transcripts/day for QA).
--   • Compliance keyword detection ("did we say the legally-required
--     disclaimer?").
--   • Sentiment analysis input.
--
-- Each transcription job is bound to a voice_recording_id + a provider
-- (deepgram, assemblyai, whisper, openai-realtime). Results include
-- per-word timing for the dashboard player to highlight as it scrubs.

CREATE TABLE IF NOT EXISTS voice_transcription_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    recording_id    UUID NOT NULL,
    -- 'DEEPGRAM','ASSEMBLY_AI','WHISPER','OPENAI_REALTIME','AZURE_STT'.
    provider        TEXT NOT NULL,
    -- Auto-detect when null; otherwise BCP-47 ('en-US','es-MX',...).
    language        TEXT,
    -- Two-speaker diarization (caller + agent) is common; multi-party
    -- conference calls request more.
    diarize         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Optional vocabulary boosting — proper nouns + product names.
    keywords        TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED')),
    -- Per-job billing snapshot.
    cost_cents      INTEGER NOT NULL DEFAULT 0,
    -- Full text — what the player + search uses.
    full_text       TEXT,
    -- Confidence score for the entire transcript (0..1). Sub-0.5 calls
    -- get re-queued with a more accurate (slower, costlier) provider.
    confidence      DOUBLE PRECISION,
    -- Sentiment derived from the transcript (-1..+1). NULL until
    -- analyzed. The inbound-classifier service post-processes here.
    sentiment       DOUBLE PRECISION,
    error_message   TEXT,
    duration_ms     INTEGER,
    triggered_by    UUID,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (recording_id, provider)
);

CREATE INDEX IF NOT EXISTS voice_transcription_jobs_due_idx
    ON voice_transcription_jobs (state, created_at) WHERE state = 'QUEUED';
CREATE INDEX IF NOT EXISTS voice_transcription_jobs_recording_idx
    ON voice_transcription_jobs (recording_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_transcription_jobs_search_idx
    ON voice_transcription_jobs USING GIN (to_tsvector('english', COALESCE(full_text, '')));

-- Per-word segments with timing and speaker label.
CREATE TABLE IF NOT EXISTS voice_transcription_segments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id          UUID NOT NULL REFERENCES voice_transcription_jobs(id) ON DELETE CASCADE,
    speaker         TEXT,             -- 'caller', 'agent', or numeric label for multi-party
    start_ms        INTEGER NOT NULL,
    end_ms          INTEGER NOT NULL,
    text            TEXT NOT NULL,
    confidence      DOUBLE PRECISION,
    -- Optional intent / entity annotations from a downstream NLU pass.
    annotations     JSONB
);

CREATE INDEX IF NOT EXISTS voice_transcription_segments_job_idx
    ON voice_transcription_segments (job_id, start_ms);
-- Sender IP / domain warmup ramp scheduler.
--
-- The `warmup` module already tracks ESP warmup state; this module adds
-- the *day-by-day ramp schedule* that drives "send up to N messages
-- today from this new IP/domain". Email IPs warm linearly; SMS short-
-- codes ramp by carrier-imposed steps; WhatsApp tiers ramp by 24h
-- conversation counts.
--
-- The send pipeline calls `quotaForToday(senderId)` before dispatch to
-- check whether today's budget is exhausted. The scheduler advances
-- ramp steps daily and surfaces a "ready to graduate" flag once the
-- top of the curve has been comfortably sustained.

CREATE TABLE IF NOT EXISTS warmup_ramps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The sender being warmed. References sender-identities.id.
    sender_id       UUID NOT NULL,
    -- 'EMAIL_IP' | 'EMAIL_DOMAIN' | 'SMS_SHORTCODE' | 'WHATSAPP_TIER'.
    kind            TEXT NOT NULL CHECK (kind IN ('EMAIL_IP','EMAIL_DOMAIN','SMS_SHORTCODE','WHATSAPP_TIER')),
    -- 'SCHEDULED' (not started) | 'ACTIVE' | 'PAUSED' | 'COMPLETED' |
    -- 'FAILED' (blocked by carrier or bounced too hard).
    state           TEXT NOT NULL DEFAULT 'SCHEDULED'
        CHECK (state IN ('SCHEDULED','ACTIVE','PAUSED','COMPLETED','FAILED')),
    -- The full curve as a JSONB array of daily quotas:
    --   [{day: 1, sendBudget: 50}, {day: 2, sendBudget: 100}, ...].
    -- Allowed to be edited mid-ramp (e.g. extend if reputation flat-lines).
    schedule        JSONB NOT NULL,
    current_day     INTEGER NOT NULL DEFAULT 0,
    -- Cumulative counters so we can render "12,500/15,000 today" tiles.
    sent_today      INTEGER NOT NULL DEFAULT 0,
    -- Soft-skip when reputation craters mid-ramp; the worker auto-pauses.
    pause_reason    TEXT,
    -- When the top-of-curve has held for the configured "stable days"
    -- the ramp is considered COMPLETED. Defaults below.
    stable_days_required INTEGER NOT NULL DEFAULT 7,
    stable_days_so_far INTEGER NOT NULL DEFAULT 0,
    -- The day the schedule was last advanced.
    last_advanced_on DATE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (sender_id, kind)
);

CREATE INDEX IF NOT EXISTS warmup_ramps_active_idx
    ON warmup_ramps (state) WHERE state = 'ACTIVE';
CREATE INDEX IF NOT EXISTS warmup_ramps_tenant_idx
    ON warmup_ramps (tenant_id, created_at DESC);

-- Daily counters so the dashboard can render the "actual vs scheduled"
-- chart. One row per (ramp, day).
CREATE TABLE IF NOT EXISTS warmup_ramp_daily (
    ramp_id         UUID NOT NULL REFERENCES warmup_ramps(id) ON DELETE CASCADE,
    day             DATE NOT NULL,
    send_budget     INTEGER NOT NULL,
    sends_attempted INTEGER NOT NULL DEFAULT 0,
    sends_delivered INTEGER NOT NULL DEFAULT 0,
    bounces         INTEGER NOT NULL DEFAULT 0,
    spam_reports    INTEGER NOT NULL DEFAULT 0,
    notes           TEXT,
    PRIMARY KEY (ramp_id, day)
);
-- Outbound webhook delivery attempts (per event per endpoint)
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              UUID DEFAULT gen_random_uuid(),
  webhook_id      UUID NOT NULL,     -- FK to webhooks table
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  event_type      TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,     -- SHA-256 of body; used for dedup + integrity
  attempt_num     INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  response_status INTEGER,
  response_body   TEXT,
  error_msg       TEXT,
  duration_ms     INTEGER,
  next_retry_at   TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wd_status_ck CHECK (status IN ('PENDING','SENDING','DELIVERED','FAILED','EXHAUSTED','DISCARDED')),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS webhook_deliveries_default PARTITION OF webhook_deliveries DEFAULT;
CREATE INDEX IF NOT EXISTS wd_webhook_idx      ON webhook_deliveries(webhook_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wd_project_idx      ON webhook_deliveries(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wd_next_retry_idx   ON webhook_deliveries(next_retry_at)
  WHERE status IN ('PENDING','FAILED') AND next_retry_at IS NOT NULL;

-- Delivery events log (one row per HTTP attempt)
CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id  UUID NOT NULL, -- references webhook_deliveries(id) logically
  attempt_num  INTEGER NOT NULL,
  endpoint_url TEXT NOT NULL,
  request_headers  JSONB NOT NULL DEFAULT '{}',
  response_status  INTEGER,
  response_headers JSONB NOT NULL DEFAULT '{}',
  response_body    TEXT,
  duration_ms      INTEGER,
  error_msg        TEXT,
  attempted_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wda_delivery_idx ON webhook_delivery_attempts(delivery_id, attempt_num);

-- Manual replay queue (for "replay all failed since X" UI action)
CREATE TABLE IF NOT EXISTS webhook_replay_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id      UUID NOT NULL,
  project_id      UUID NOT NULL,
  requested_by    UUID NOT NULL,
  from_time       TIMESTAMPTZ NOT NULL,
  to_time         TIMESTAMPTZ NOT NULL,
  event_types     TEXT[] NOT NULL DEFAULT '{}',
  total_queued    INTEGER,
  total_sent      INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wrr_status_ck CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED'))
);
CREATE INDEX IF NOT EXISTS wrr_webhook_idx ON webhook_replay_requests(webhook_id, created_at DESC);
-- Webhook delivery replay.
--
-- `webhook-deliveries` records every outbound webhook attempt. Customers
-- regularly ask "we had an outage on our side from 14:00–15:30 — can
-- you re-deliver the events you sent during that window?". Manual one-
-- off replays are fine via the existing module; this surface is the
-- *job* for batched replays:
--
--   • The operator selects a webhook + a time range + optional event
--     filter, and we create a replay_jobs row.
--   • A worker streams matching webhook_deliveries through the same
--     dispatcher pipeline, but marked with `X-Com0-Replay: true` so
--     the customer can dedupe.
--   • Each replayed delivery gets its own row in webhook_deliveries
--     (so the original timeline isn't mutated) plus a back-pointer to
--     the job + the original delivery id.

CREATE TABLE IF NOT EXISTS webhook_replay_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    webhook_id      UUID NOT NULL,
    -- Time window the replay covers (filters by original delivery's
    -- created_at).
    range_start     TIMESTAMPTZ NOT NULL,
    range_end       TIMESTAMPTZ NOT NULL,
    -- Optional event-topic filter (e.g. 'message.delivered').
    topic_filter    TEXT,
    -- Optional: replay only deliveries that originally failed (non-2xx).
    failures_only   BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED')),
    total_candidates BIGINT NOT NULL DEFAULT 0,
    delivered       BIGINT NOT NULL DEFAULT 0,
    failed          BIGINT NOT NULL DEFAULT 0,
    -- Cursor for worker resume; tuple (created_at, id) of last delivery
    -- shipped during this job.
    cursor_at       TIMESTAMPTZ,
    cursor_id       UUID,
    triggered_by    UUID,
    reason          TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webhook_replay_jobs_state_idx
    ON webhook_replay_jobs (state, created_at);
CREATE INDEX IF NOT EXISTS webhook_replay_jobs_tenant_idx
    ON webhook_replay_jobs (tenant_id, created_at DESC);

-- Map each replayed delivery back to the job + original. We don't add
-- columns to the existing webhook_deliveries table — instead this
-- mapping table joins after the fact, so callers that don't care about
-- replays don't see clutter.
CREATE TABLE IF NOT EXISTS webhook_replay_attempts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id          UUID NOT NULL REFERENCES webhook_replay_jobs(id) ON DELETE CASCADE,
    -- The original delivery being replayed.
    original_delivery_id UUID NOT NULL,
    -- The new delivery row we created during the replay.
    replay_delivery_id UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_replay_attempts_job_idx
    ON webhook_replay_attempts (job_id);
CREATE INDEX IF NOT EXISTS webhook_replay_attempts_original_idx
    ON webhook_replay_attempts (original_delivery_id);
-- Webhook signing-secret rotation.
--
-- The standard pattern: a webhook normally has *one* secret. Rotation
-- introduces a brief window where it has *two* — the old secret stays
-- active for `overlapSeconds` so customer endpoints can switch to the
-- new key without a momentary outage.
--
-- We model this as an extra table (rather than columns on `webhooks`)
-- so deliveries can sign with all currently-active secrets and the
-- receiver can accept either. After the overlap, the old secret is
-- soft-deleted; we keep it in this table for the audit window.

CREATE TABLE IF NOT EXISTS webhook_signing_secrets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    webhook_id      UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    secret          TEXT NOT NULL,
    label           TEXT,                            -- "primary", "rotated 2026-04-01", etc.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE','ROTATING','REVOKED')),
    activated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ,                     -- non-null when status = ROTATING
    revoked_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webhook_signing_secrets_webhook_idx
    ON webhook_signing_secrets (webhook_id, status);
CREATE INDEX IF NOT EXISTS webhook_signing_secrets_expiring_idx
    ON webhook_signing_secrets (expires_at)
    WHERE status = 'ROTATING';
-- Webhook event transformations — Svix-class pipeline on outbound hooks.
--
-- Why customers want this: Com0 fires a canonical event payload (e.g.
-- `{ type: "message.delivered", data: {...} }`) for every state change.
-- But the customer's receiving service often wants a *specific* shape:
-- - skip events of type X
-- - rename `data.contact.id` → `recipientId`
-- - map provider name from 'twilio' → 'TWILIO_US'
-- - drop the message body for HIPAA scope
--
-- Without this pipeline they'd have to write a glue Lambda. With it, they
-- author a small filter+map expression in our DSL (a tiny JSONPath +
-- inline JS object syntax, sandboxed) and we apply it on every outbound
-- webhook fire.
--
-- Why we keep transforms versioned: it's a real production-shaping
-- mechanism — a bad transform silently breaks billing downstream. Every
-- save is a new version; deploy reuses the active version id captured at
-- "applied" time so an in-flight retry doesn't surprise-flip to a new
-- transform.

CREATE TABLE IF NOT EXISTS webhook_transforms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- Optional: pin this transform to a single webhook endpoint. NULL =
    -- applies to every webhook the project fires that isn't pinned.
    webhook_id      UUID,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Subset of event types this transform applies to (e.g.
    -- ['message.delivered','message.failed']). Empty = all events.
    event_types     TEXT[] NOT NULL DEFAULT '{}',
    -- The currently-active version. NULL until first apply.
    active_version_id UUID,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, project_id, name)
);
CREATE INDEX IF NOT EXISTS webhook_transforms_project_idx
    ON webhook_transforms (tenant_id, project_id, enabled);
CREATE INDEX IF NOT EXISTS webhook_transforms_webhook_idx
    ON webhook_transforms (webhook_id) WHERE webhook_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS webhook_transform_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transform_id    UUID NOT NULL REFERENCES webhook_transforms(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    -- Optional filter expression. Returns truthy to keep, falsy to drop.
    --   "data.amount > 100"
    --   "data.contact.country == 'US'"
    filter_expr     TEXT,
    -- The mapping. Either:
    --  - "map": { renamePaths: {"old.path":"new.path"}, drop: [...] }
    --  - "templateJson": full Handlebars JSON template applied to the
    --     canonical event, output replaces the body verbatim.
    transform_spec  JSONB NOT NULL,
    -- 'DRAFT' | 'APPLIED' | 'ARCHIVED' — APPLIED is the live version.
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','APPLIED','ARCHIVED')),
    -- Optional dry-run results from the dashboard "test against last N events".
    sample_result   JSONB,
    notes           TEXT,
    applied_at      TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (transform_id, version)
);
CREATE INDEX IF NOT EXISTS webhook_transform_versions_idx
    ON webhook_transform_versions (transform_id, status, version DESC);

-- Optional: per-event firing log. Useful when "my webhook stopped getting
-- event X" and we need to prove whether a transform filtered it out.
-- Sweep after 7d.
CREATE TABLE IF NOT EXISTS webhook_transform_applications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    transform_id    UUID NOT NULL REFERENCES webhook_transforms(id) ON DELETE CASCADE,
    version_id      UUID NOT NULL REFERENCES webhook_transform_versions(id) ON DELETE CASCADE,
    event_type      TEXT NOT NULL,
    -- 'kept' | 'dropped' | 'errored'
    outcome         TEXT NOT NULL,
    error           TEXT,
    applied_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_transform_applications_sweep_idx
    ON webhook_transform_applications (applied_at);
CREATE INDEX IF NOT EXISTS webhook_transform_applications_transform_idx
    ON webhook_transform_applications (transform_id, applied_at DESC);
-- WebRTC signaling backend.
--
-- The realtime hub handles the actual transport (WebSocket + STUN/TURN);
-- this module owns the *control-plane* state behind in-app voice/video:
-- room registry, participant lifecycle, ICE candidate exchange records
-- (kept short for debug — replay is not the goal), call recordings
-- pointer, and DTMF/control-channel events.
--
-- Most rows are short-lived. The sweep worker drops `closed` rooms +
-- their participants after 24h; recordings live in voice-recording.

CREATE TABLE IF NOT EXISTS webrtc_rooms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Optional conversation correlation — drives "this call is part of
    -- conversation thread X" in the inbox.
    conversation_id UUID,
    -- 'PSTN_BRIDGE' = PSTN call legs joined into the WebRTC SFU;
    -- 'P2P'        = strict peer-to-peer (no SFU);
    -- 'SFU'        = mediasoup SFU with N participants;
    -- 'BROADCAST'  = one publisher, many viewers.
    kind            TEXT NOT NULL CHECK (kind IN ('PSTN_BRIDGE','P2P','SFU','BROADCAST')),
    -- 'LOBBY' (created, waiting for first join) | 'ACTIVE' | 'CLOSED'.
    state           TEXT NOT NULL DEFAULT 'LOBBY'
        CHECK (state IN ('LOBBY','ACTIVE','CLOSED')),
    -- Max simultaneous participants. NULL = no hard cap; the SFU still
    -- has its own quota.
    max_participants INTEGER,
    -- Optional auth: a shared room secret hash — late joiners must
    -- present it. NULL = open to invited tenants.
    join_secret_hash TEXT,
    -- Set when the call ends.
    closed_reason   TEXT,
    -- Recording id from voice-recording when active.
    recording_id    UUID,
    sfu_node        TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at      TIMESTAMPTZ,
    ended_at        TIMESTAMPTZ,
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS webrtc_rooms_tenant_idx
    ON webrtc_rooms (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS webrtc_rooms_state_idx
    ON webrtc_rooms (state) WHERE state <> 'CLOSED';

CREATE TABLE IF NOT EXISTS webrtc_participants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id         UUID NOT NULL REFERENCES webrtc_rooms(id) ON DELETE CASCADE,
    -- 'USER' | 'CONTACT' | 'AGENT' | 'PSTN_LEG' (a phone caller).
    actor_kind      TEXT NOT NULL CHECK (actor_kind IN ('USER','CONTACT','AGENT','PSTN_LEG')),
    actor_id        UUID,
    display_name    TEXT,
    -- 'PUBLISHER','SUBSCRIBER','BOTH'.
    role            TEXT NOT NULL DEFAULT 'BOTH'
        CHECK (role IN ('PUBLISHER','SUBSCRIBER','BOTH')),
    -- 'JOINING','CONNECTED','RECONNECTING','LEFT','KICKED'.
    state           TEXT NOT NULL DEFAULT 'JOINING'
        CHECK (state IN ('JOINING','CONNECTED','RECONNECTING','LEFT','KICKED')),
    -- ICE/SDP debug; capped + short-lived (sweep drops after 30 min).
    last_ice_at     TIMESTAMPTZ,
    media_quality   JSONB,
    joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webrtc_participants_room_idx
    ON webrtc_participants (room_id, joined_at);
CREATE INDEX IF NOT EXISTS webrtc_participants_actor_idx
    ON webrtc_participants (actor_id, joined_at DESC) WHERE actor_id IS NOT NULL;

-- Control-channel events: chat, hand-raise, mute, screen-share toggles.
CREATE TABLE IF NOT EXISTS webrtc_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_id         UUID NOT NULL REFERENCES webrtc_rooms(id) ON DELETE CASCADE,
    participant_id  UUID REFERENCES webrtc_participants(id) ON DELETE SET NULL,
    -- 'CHAT','RAISE_HAND','LOWER_HAND','MUTE','UNMUTE','SCREEN_ON',
    -- 'SCREEN_OFF','DTMF','RECORDING_ON','RECORDING_OFF','TRANSFER'.
    kind            TEXT NOT NULL,
    payload         JSONB,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webrtc_events_room_idx
    ON webrtc_events (room_id, occurred_at);
-- WhatsApp Business message templates (HSMs) + approval lifecycle.
--
-- WhatsApp ⩾v2 requires that every template-typed (non-session) outbound
-- message use a Meta-approved template. The template is submitted to
-- Meta's review queue, sits in PENDING for hours-to-days, and lands as
-- APPROVED, REJECTED (with reason), or PAUSED (delivery quality flagged).
-- An approved template is also versioned: a CONTENT_CHANGE causes Meta to
-- re-queue review for the new version while the old one keeps sending.
--
-- This table tracks the live state per (tenant, project, WABA, locale).
-- A poller calls Meta's Graph API every ~5 minutes and updates the local
-- status. The dispatcher rejects sends for non-APPROVED templates with a
-- clear error code so customers fix it instead of getting silent failures.

CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    waba_id         TEXT NOT NULL,   -- WhatsApp Business Account id
    name            TEXT NOT NULL CHECK (name ~ '^[a-z0-9_]{1,512}$'),
    language        TEXT NOT NULL,   -- BCP-47 locale, e.g. 'en_US','pt_BR'
    -- 'AUTHENTICATION' | 'MARKETING' | 'UTILITY'
    category        TEXT NOT NULL CHECK (category IN
        ('AUTHENTICATION','MARKETING','UTILITY')),
    -- Body of the template (header/body/footer/buttons) as canonical JSON.
    components      JSONB NOT NULL,
    -- 'DRAFT' | 'SUBMITTED' | 'PENDING' | 'IN_APPEAL' | 'APPROVED'
    --   | 'REJECTED' | 'DISABLED' | 'PAUSED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SUBMITTED','PENDING','IN_APPEAL','APPROVED',
                          'REJECTED','DISABLED','PAUSED')),
    -- Meta's template id (once accepted into the queue).
    meta_template_id TEXT,
    -- Quality rating Meta reports back: 'GREEN','YELLOW','RED','UNKNOWN'.
    quality_rating  TEXT,
    rejection_reason TEXT,
    -- Reason for PAUSED (Meta gives a string like 'message_quality').
    paused_reason   TEXT,
    last_polled_at  TIMESTAMPTZ,
    submitted_at    TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- One template per (waba, name, language). Reflects Meta's uniqueness.
    UNIQUE (waba_id, name, language)
);
CREATE INDEX IF NOT EXISTS whatsapp_templates_tenant_idx
    ON whatsapp_templates (tenant_id, status);
CREATE INDEX IF NOT EXISTS whatsapp_templates_poll_idx
    ON whatsapp_templates (status, last_polled_at NULLS FIRST)
    WHERE status IN ('SUBMITTED','PENDING','IN_APPEAL','APPROVED');

-- Per-version body history. Meta requires re-approval for content changes;
-- we keep both old (still-sendable) and new (in-review) bodies until the
-- new one is APPROVED, then archive the old.
CREATE TABLE IF NOT EXISTS whatsapp_template_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_id     UUID NOT NULL REFERENCES whatsapp_templates(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    components      JSONB NOT NULL,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','ARCHIVED')),
    meta_template_id TEXT,
    rejection_reason TEXT,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_at     TIMESTAMPTZ,
    archived_at     TIMESTAMPTZ,
    UNIQUE (template_id, version)
);
CREATE INDEX IF NOT EXISTS whatsapp_template_versions_template_idx
    ON whatsapp_template_versions (template_id, version DESC);
-- Workflow run history + per-step trace.
--
-- The workflow runtime (Temporal-backed in production) emits a row
-- per run + a row per step transition. These tables are the operator
-- visibility layer: "which workflows are firing right now, where did
-- they fail, and can I replay this one?"
--
-- We persist enough trace to drive a flame graph in the dashboard
-- without dragging in the full Temporal event log — that lives in
-- Temporal's own DB; this is the curated subset.

CREATE TABLE IF NOT EXISTS workflow_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    workflow_id     UUID NOT NULL,
    -- Run identity inside Temporal — null when running off the local
    -- dev stub.
    temporal_run_id TEXT,
    -- What kicked it off. The dashboard groups runs by trigger so
    -- spikes from a single source are obvious.
    trigger_kind    TEXT NOT NULL,
    trigger_payload JSONB,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','COMPLETED','FAILED','TIMED_OUT','REPLAYED','CANCELLED')),
    -- A run that's been replayed points at the original via parent_run_id.
    parent_run_id   UUID,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    duration_ms     INT,
    last_error      TEXT
);

CREATE INDEX IF NOT EXISTS workflow_runs_workflow_started_idx
    ON workflow_runs (workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS workflow_runs_project_status_idx
    ON workflow_runs (project_id, status, started_at DESC);

CREATE TABLE IF NOT EXISTS workflow_run_steps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id          UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    step_id         TEXT NOT NULL,                       -- the DSL node id
    step_kind       TEXT NOT NULL,                       -- TRIGGER|WAIT|BRANCH|SEND|...
    status          TEXT NOT NULL CHECK (status IN ('STARTED','SUCCEEDED','FAILED','SKIPPED')),
    input_json      JSONB,
    output_json     JSONB,
    error_message   TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ,
    duration_ms     INT
);

CREATE INDEX IF NOT EXISTS workflow_run_steps_run_idx
    ON workflow_run_steps (run_id, started_at);
-- Workflow catalog: definitions and immutable version history.
-- The Temporal-backed runtime consumes published versions; the
-- control plane owns authoring, versioning, publishing, and the
-- manual-trigger API. workflow_runs + workflow_run_steps live in
-- _seed_workflow_runs.sql (already created, depends on this file).

CREATE TABLE workflows (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug              VARCHAR(80)   NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  description       VARCHAR(280),
  status            VARCHAR(12)   NOT NULL DEFAULT 'DRAFT'
                                  CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  -- Points at the currently live version; NULL when draft or archived
  active_version_id UUID,
  dsl_json          JSONB         NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,
  UNIQUE (project_id, slug)
);

CREATE INDEX ON workflows (project_id, status)  WHERE deleted_at IS NULL;
CREATE INDEX ON workflows (tenant_id)           WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Immutable version snapshots.
-- Every save creates a new row; published versions are never mutated.

CREATE TABLE workflow_versions (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id   UUID        NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version       INT         NOT NULL,
  -- React Flow graph serialised by the dashboard editor
  dsl           JSONB       NOT NULL,
  -- Trigger configuration array (cron, event, webhook, manual, ...)
  triggers      JSONB,
  -- Set when this version is promoted to active
  published_by  UUID,
  published_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);

CREATE INDEX ON workflow_versions (workflow_id, version DESC);

-- Add FK from workflows back to workflow_versions after both tables exist
ALTER TABLE workflows
  ADD CONSTRAINT workflows_active_version_fk
  FOREIGN KEY (active_version_id) REFERENCES workflow_versions(id)
  DEFERRABLE INITIALLY DEFERRED;
-- Schema drift patch: adds columns that exist in seed SQL / service code
-- but are missing from the Prisma-generated schema (prisma db push only
-- creates the minimal columns defined in schema.prisma).
--
-- Run order: after migrate (prisma db push) and before control-plane starts.
-- All statements use IF NOT EXISTS so re-running is safe.

-- -----------------------------------------------------------------------
-- email_sender_domains: add SPF/DMARC tracking columns
-- (referenced by email-sender-auth.service.ts INSERT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE email_sender_domains
  ADD COLUMN IF NOT EXISTS spf_status      TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS dkim_status     TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS dmarc_status    TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS spf_expected    TEXT,
  ADD COLUMN IF NOT EXISTS dmarc_expected  TEXT,
  ADD COLUMN IF NOT EXISTS spf_observed    TEXT,
  ADD COLUMN IF NOT EXISTS dmarc_observed  TEXT,
  ADD COLUMN IF NOT EXISTS last_polled_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verified_at     TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- email_dkim_keys: add lifecycle + key-size columns
-- (referenced by email-sender-auth.service.ts INSERT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE email_dkim_keys
  ADD COLUMN IF NOT EXISTS bit_length    INTEGER NOT NULL DEFAULT 2048,
  ADD COLUMN IF NOT EXISTS activated_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retired_at    TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- knowledge_bases: add soft-delete + ingest metadata columns
-- (referenced by knowledge.service.ts SELECT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE knowledge_bases
  ADD COLUMN IF NOT EXISTS document_count       INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_ingest_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at      TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- messages: add provider + ancillary columns used by logs.service.ts
-- -----------------------------------------------------------------------
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS provider      TEXT,
  ADD COLUMN IF NOT EXISTS campaign_id   UUID,
  ADD COLUMN IF NOT EXISTS body_preview  TEXT,
  ADD COLUMN IF NOT EXISTS failure_code  TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS conversation_id UUID,
  ADD COLUMN IF NOT EXISTS provider_kind TEXT,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB,
  ADD COLUMN IF NOT EXISTS payload_json  JSONB,
  ADD COLUMN IF NOT EXISTS rendered_json JSONB,
  ADD COLUMN IF NOT EXISTS sender_identity_id UUID,
  ADD COLUMN IF NOT EXISTS read_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS template_version_id UUID,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- message_templates: add flattened content columns used by
-- snapshots.service.ts rollback restore path.
-- (canonical form lives in template_versions; this is a write-through
--  cache for fast single-row restores)
-- -----------------------------------------------------------------------
ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS channel       TEXT,
  ADD COLUMN IF NOT EXISTS locale        TEXT,
  ADD COLUMN IF NOT EXISTS subject       TEXT,
  ADD COLUMN IF NOT EXISTS body_text     TEXT,
  ADD COLUMN IF NOT EXISTS body_html     TEXT,
  ADD COLUMN IF NOT EXISTS push_title    TEXT,
  ADD COLUMN IF NOT EXISTS push_body     TEXT,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB;

-- -----------------------------------------------------------------------
-- inbound_routing_rules: add match_json / action_json columns.
-- Two seed files define this table differently (_seed_inbound_routing.sql
-- has channel-based columns while _seed_routing_rules.sql has match_json).
-- Since CREATE TABLE IF NOT EXISTS means only the first seed wins, we
-- patch-in the columns from the other seed to ensure both are present.
-- -----------------------------------------------------------------------
ALTER TABLE inbound_routing_rules
  ADD COLUMN IF NOT EXISTS match_json   JSONB,
  ADD COLUMN IF NOT EXISTS action_json  JSONB;

-- -----------------------------------------------------------------------
-- Add columns missing from prisma db push but required by raw SQL queries
-- -----------------------------------------------------------------------
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS project_id UUID,
  ADD COLUMN IF NOT EXISTS template_id UUID;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS project_id UUID;

ALTER TABLE billing_credits
  ADD COLUMN IF NOT EXISTS amount_micros_usd BIGINT;

ALTER TABLE billing_refunds
  ADD COLUMN IF NOT EXISTS invoice_id UUID;

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS provider VARCHAR(40);

ALTER TABLE email_bounce_events
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

ALTER TABLE sso_configs
  ADD COLUMN IF NOT EXISTS enabled BOOLEAN;

ALTER TABLE cascade_executions
  ADD COLUMN IF NOT EXISTS rule_set_id UUID,
  ADD COLUMN IF NOT EXISTS status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS steps_sent INT DEFAULT 0;

ALTER TABLE cascade_step_executions
  ADD COLUMN IF NOT EXISTS execution_id UUID;

ALTER TABLE fx_rates
  ADD COLUMN IF NOT EXISTS rate NUMERIC;

ALTER TABLE ai_agents
  ADD COLUMN IF NOT EXISTS tools_json JSONB;

ALTER TABLE email_domain_check_log
  ADD COLUMN IF NOT EXISTS record_id TEXT;

ALTER TABLE conversation_sla_breaches
  ADD COLUMN IF NOT EXISTS project_id UUID;

-- -----------------------------------------------------------------------
-- users: add handle column used by notes mention resolution
-- -----------------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS handle TEXT;

-- -----------------------------------------------------------------------
-- analytics_events: used by conversion-funnels service
-- -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_events (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL,
  project_id     UUID         NOT NULL,
  contact_id     UUID,
  recipient_id   UUID,
  event          TEXT         NOT NULL,
  campaign_id    UUID,
  link_url       TEXT,
  channel        TEXT,
  source         TEXT,
  metadata_json  JSONB        NOT NULL DEFAULT '{}',
  occurred_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

ALTER TABLE analytics_events
  ADD COLUMN IF NOT EXISTS event        TEXT,
  ADD COLUMN IF NOT EXISTS campaign_id  UUID,
  ADD COLUMN IF NOT EXISTS link_url     TEXT;

CREATE INDEX IF NOT EXISTS analytics_events_tenant_project_occurred
  ON analytics_events (tenant_id, project_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_recipient
  ON analytics_events (tenant_id, project_id, recipient_id, occurred_at DESC);

-- -----------------------------------------------------------------------
-- Add missing unique constraints referenced by ON CONFLICT clauses
-- -----------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dnc_entries_hashed_registry_hash_key') THEN
    ALTER TABLE dnc_entries_hashed ADD CONSTRAINT dnc_entries_hashed_registry_hash_key UNIQUE (registry_id, hash_full);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dnc_entries_registry_phone_key') THEN
    ALTER TABLE dnc_entries ADD CONSTRAINT dnc_entries_registry_phone_key UNIQUE (registry_id, phone_number);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_tenant_idempotency_key ON usage_records (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS dlq_messages_tenant_idempotency_key ON dlq_messages (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS dlq_messages_message_id_unique ON dlq_messages (message_id);
CREATE UNIQUE INDEX IF NOT EXISTS messages_project_idempotency_key ON messages (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
