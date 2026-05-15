-- CSV/JSONL contact import jobs
CREATE TABLE IF NOT EXISTS contact_import_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  name            TEXT NOT NULL,
  source_type     TEXT NOT NULL DEFAULT 'CSV',   -- CSV | JSONL | SFTP | API
  file_key        TEXT,                          -- S3 object key of uploaded file
  file_size_bytes BIGINT,
  row_count       INTEGER,                       -- set after parse
  status          TEXT NOT NULL DEFAULT 'PENDING',
  column_mapping  JSONB NOT NULL DEFAULT '{}',   -- {"csv_col": "contact_field", ...}
  options_json    JSONB NOT NULL DEFAULT '{}',   -- dedup strategy, list_id, tag, etc.
  rows_processed  INTEGER NOT NULL DEFAULT 0,
  rows_created    INTEGER NOT NULL DEFAULT 0,
  rows_updated    INTEGER NOT NULL DEFAULT 0,
  rows_skipped    INTEGER NOT NULL DEFAULT 0,
  rows_failed     INTEGER NOT NULL DEFAULT 0,
  error_msg       TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_by      UUID NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT cij_source_ck CHECK (source_type IN ('CSV','JSONL','SFTP','API')),
  CONSTRAINT cij_status_ck  CHECK (status IN (
    'PENDING','PARSING','RUNNING','COMPLETED','FAILED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS cij_project_idx  ON contact_import_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cij_running_idx  ON contact_import_jobs(status) WHERE status IN ('PENDING','PARSING','RUNNING');

-- Per-row error log (sampled: first 1000 failures only)
CREATE TABLE IF NOT EXISTS contact_import_errors (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      UUID NOT NULL REFERENCES contact_import_jobs(id) ON DELETE CASCADE,
  row_num     INTEGER NOT NULL,
  raw_data    JSONB NOT NULL DEFAULT '{}',
  error_msg   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cie_job_idx ON contact_import_errors(job_id, row_num);

-- Upload presigned URL tokens (short-lived, maps to S3 key)
CREATE TABLE IF NOT EXISTS contact_import_upload_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  file_key    TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'text/csv',
  expires_at  TIMESTAMPTZ NOT NULL,
  used        BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ciut_project_idx ON contact_import_upload_tokens(project_id, expires_at);
