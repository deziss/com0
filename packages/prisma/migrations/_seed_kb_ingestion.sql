-- Knowledge base sources (what gets ingested)
CREATE TABLE IF NOT EXISTS kb_sources (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  knowledge_base_id UUID NOT NULL,
  name            TEXT NOT NULL,
  source_type     TEXT NOT NULL,    -- URL | PDF | TEXT | NOTION | CONFLUENCE | GDRIVE | SLACK
  source_url      TEXT,
  source_config   JSONB NOT NULL DEFAULT '{}',   -- connector-specific config (encrypted refs)
  status          TEXT NOT NULL DEFAULT 'PENDING',
  chunk_size      INTEGER NOT NULL DEFAULT 512,
  chunk_overlap   INTEGER NOT NULL DEFAULT 64,
  embedding_model TEXT NOT NULL DEFAULT 'text-embedding-3-small',
  last_ingested_at TIMESTAMPTZ,
  doc_count       INTEGER NOT NULL DEFAULT 0,
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kbs_type_ck   CHECK (source_type IN ('URL','PDF','TEXT','NOTION','CONFLUENCE','GDRIVE','SLACK')),
  CONSTRAINT kbs_status_ck CHECK (status IN ('PENDING','CRAWLING','PROCESSING','COMPLETED','FAILED','DISABLED'))
);
CREATE INDEX IF NOT EXISTS kbs_kb_idx      ON kb_sources(knowledge_base_id);
CREATE INDEX IF NOT EXISTS kbs_project_idx ON kb_sources(project_id);

-- Individual ingestion jobs (one per source per refresh)
CREATE TABLE IF NOT EXISTS kb_ingestion_jobs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id       UUID NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  project_id      UUID NOT NULL,
  trigger         TEXT NOT NULL DEFAULT 'MANUAL',  -- MANUAL | SCHEDULED | WEBHOOK
  status          TEXT NOT NULL DEFAULT 'QUEUED',
  docs_found      INTEGER NOT NULL DEFAULT 0,
  docs_processed  INTEGER NOT NULL DEFAULT 0,
  chunks_created  INTEGER NOT NULL DEFAULT 0,
  embeddings_done INTEGER NOT NULL DEFAULT 0,
  error_msg       TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT kij_trigger_ck CHECK (trigger  IN ('MANUAL','SCHEDULED','WEBHOOK')),
  CONSTRAINT kij_status_ck  CHECK (status   IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED'))
);
CREATE INDEX IF NOT EXISTS kij_source_idx   ON kb_ingestion_jobs(source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kij_running_idx  ON kb_ingestion_jobs(status) WHERE status IN ('QUEUED','RUNNING');

-- Document chunks (stored in vector DB; this table is the metadata index)
CREATE TABLE IF NOT EXISTS kb_chunks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id       UUID NOT NULL REFERENCES kb_sources(id) ON DELETE CASCADE,
  job_id          UUID NOT NULL REFERENCES kb_ingestion_jobs(id) ON DELETE CASCADE,
  doc_url         TEXT,
  doc_title       TEXT,
  chunk_index     INTEGER NOT NULL,
  content_hash    TEXT NOT NULL,          -- SHA-256 of text; dedup
  token_count     INTEGER,
  vector_id       TEXT,                   -- Qdrant point ID
  embedding_model TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_id, content_hash)        -- skip re-embedding unchanged chunks
);
CREATE INDEX IF NOT EXISTS kbc_source_idx ON kb_chunks(source_id);
CREATE INDEX IF NOT EXISTS kbc_job_idx    ON kb_chunks(job_id);

-- Source refresh schedules
CREATE TABLE IF NOT EXISTS kb_source_schedules (
  source_id       UUID PRIMARY KEY REFERENCES kb_sources(id) ON DELETE CASCADE,
  cron_expr       TEXT NOT NULL,    -- e.g. "0 2 * * *"
  timezone        TEXT NOT NULL DEFAULT 'UTC',
  next_run_at     TIMESTAMPTZ NOT NULL,
  last_run_at     TIMESTAMPTZ,
  is_active       BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS kbss_next_run_idx ON kb_source_schedules(next_run_at) WHERE is_active = true;
