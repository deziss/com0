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
    IF NOT EXISTS (
        SELECT 1 
        FROM pg_constraint 
        WHERE conname = 'fk_ab_winner_variant'
    ) THEN
        ALTER TABLE ab_experiments
            ADD CONSTRAINT fk_ab_winner_variant
            FOREIGN KEY (winner_variant_id) REFERENCES ab_variants(id)
            DEFERRABLE INITIALLY DEFERRED;
    END IF;
END
$$;
