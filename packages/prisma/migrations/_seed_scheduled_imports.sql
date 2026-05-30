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
