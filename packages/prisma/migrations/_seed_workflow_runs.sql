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
