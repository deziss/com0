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
