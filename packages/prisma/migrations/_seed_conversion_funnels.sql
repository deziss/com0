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
