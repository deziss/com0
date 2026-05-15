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
