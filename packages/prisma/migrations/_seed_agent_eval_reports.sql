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
