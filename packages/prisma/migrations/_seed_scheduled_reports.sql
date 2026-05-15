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
