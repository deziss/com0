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
