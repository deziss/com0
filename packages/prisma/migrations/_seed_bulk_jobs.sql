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
