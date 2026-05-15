-- Tenant-initiated data export pipeline.
--
-- Tenants can export any combination of: contacts, messages, conversations,
-- audit-log, suppression-list, DNC-block-events, billing-records. The export
-- worker streams from Postgres (and ClickHouse for analytics data) into
-- newline-delimited JSON or CSV, encrypts with the tenant's DEK, uploads to
-- either the Com0-managed S3 bucket or the tenant's own bucket/SFTP. DSR
-- pipelines use this same machinery for GDPR "right of access" responses.
--
-- Schedules (recurring exports) are separate rows so ops dashboards can see
-- "this tenant has a nightly contact export → S3" without polluting the
-- one-time-export history.

CREATE TABLE IF NOT EXISTS data_exports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,               -- null = tenant-wide
    -- 'CONTACTS' | 'MESSAGES' | 'CONVERSATIONS' | 'AUDIT' | 'SUPPRESSION'
    -- | 'BILLING' | 'DNC_EVENTS' | 'FULL' (all of the above zipped together)
    export_type     TEXT NOT NULL
        CHECK (export_type IN
            ('CONTACTS','MESSAGES','CONVERSATIONS','AUDIT','SUPPRESSION',
             'BILLING','DNC_EVENTS','FULL')),
    -- 'CSV' | 'NDJSON'
    format          TEXT NOT NULL DEFAULT 'NDJSON'
        CHECK (format IN ('CSV','NDJSON')),
    -- Optional date filter for message/audit data.
    date_from       TIMESTAMPTZ,
    date_to         TIMESTAMPTZ,
    -- Where to deliver.
    -- 'COM0_S3' | 'TENANT_S3' | 'SFTP' | 'GCS' | 'AZURE_BLOB'
    destination     TEXT NOT NULL DEFAULT 'COM0_S3'
        CHECK (destination IN ('COM0_S3','TENANT_S3','SFTP','GCS','AZURE_BLOB')),
    -- Encrypted destination credentials (envelope, platform KEK).
    destination_config_enc TEXT,
    -- Whether the export is encrypted with tenant DEK at rest.
    encrypt         BOOLEAN NOT NULL DEFAULT TRUE,
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'EXPIRED'
    status          TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','EXPIRED')),
    -- How the export was triggered.
    -- 'MANUAL' | 'SCHEDULE' | 'DSR'
    trigger         TEXT NOT NULL DEFAULT 'MANUAL'
        CHECK (trigger IN ('MANUAL','SCHEDULE','DSR')),
    schedule_id     UUID,               -- back-ref to data_export_schedules
    -- Progress tracking.
    rows_exported   BIGINT,
    bytes_written   BIGINT,
    error_message   TEXT,
    -- Signed download URL (COM0_S3 destination only), expires after 7 days.
    download_url    TEXT,
    download_url_expires_at TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- DSR link: the DSR request ID that triggered this export.
    dsr_request_id  UUID,
    requested_by    UUID,               -- tenant_member or api_key
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_exports_tenant_status_idx
    ON data_exports (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS data_exports_queued_idx
    ON data_exports (created_at ASC) WHERE status = 'QUEUED';

-- Per-export file parts (large exports are split into chunks).
CREATE TABLE IF NOT EXISTS data_export_files (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    export_id       UUID NOT NULL REFERENCES data_exports(id) ON DELETE CASCADE,
    -- Part index (1-based).
    part_num        INTEGER NOT NULL,
    -- S3 key or SFTP path.
    storage_key     TEXT NOT NULL,
    bytes           BIGINT,
    rows            BIGINT,
    checksum_sha256 TEXT,
    uploaded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_export_files_export_idx
    ON data_export_files (export_id, part_num);

-- Recurring export schedules.
CREATE TABLE IF NOT EXISTS data_export_schedules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    name            TEXT NOT NULL,
    export_type     TEXT NOT NULL,
    format          TEXT NOT NULL DEFAULT 'NDJSON',
    destination     TEXT NOT NULL DEFAULT 'COM0_S3',
    destination_config_enc TEXT,
    encrypt         BOOLEAN NOT NULL DEFAULT TRUE,
    -- cron expression in UTC.
    cron_expression TEXT NOT NULL,
    -- Lookback window for incremental exports ('P1D' = last 24h).
    lookback_period TEXT NOT NULL DEFAULT 'P1D',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at     TIMESTAMPTZ,
    last_run_status TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_export_schedules_tenant_enabled_idx
    ON data_export_schedules (tenant_id) WHERE enabled = TRUE;
