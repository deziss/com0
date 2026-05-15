-- Knowledge base ingestion jobs.
--
-- Each KB connector (Notion, Confluence, Drive, Slack, web crawl,
-- file upload) runs through this job table. We need three things from
-- the schema:
--
--   1. State the worker can resume from after a crash mid-ingestion.
--   2. Per-source revisit cadence — Notion pages can change weekly;
--      a one-shot file upload never does.
--   3. Per-document diff — when a re-ingest fires, we need to know
--      which docs were added / changed / removed so we can re-embed
--      only the deltas (embedding spend matters).

CREATE TABLE IF NOT EXISTS kb_ingestion_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    knowledge_base_id UUID NOT NULL,
    -- Source connector kind. New kinds get added in code; the check
    -- constraint catches typos before they cost embedding spend.
    source_kind     TEXT NOT NULL CHECK (source_kind IN
        ('NOTION','CONFLUENCE','DRIVE','SLACK','WEB','UPLOAD','GITHUB','ZENDESK')),
    -- Source-specific config (page id, repo url, channel id, etc).
    source_config_json JSONB NOT NULL,
    -- How often the worker should revisit. NULL = one-shot.
    revisit_cron    TEXT,
    -- Lifecycle.
    status          TEXT NOT NULL DEFAULT 'QUEUED'
                    CHECK (status IN ('QUEUED','RUNNING','COMPLETED','FAILED','PARTIAL')),
    -- Per-document counters from this run.
    docs_added      INT NOT NULL DEFAULT 0,
    docs_changed    INT NOT NULL DEFAULT 0,
    docs_removed    INT NOT NULL DEFAULT 0,
    docs_unchanged  INT NOT NULL DEFAULT 0,
    -- Cumulative embedding tokens used (for cost roll-up).
    embedding_tokens BIGINT NOT NULL DEFAULT 0,
    error_message   TEXT,
    -- The cursor lets the worker resume mid-ingestion (page-token /
    -- offset / next-link depending on connector). Null between runs.
    resume_cursor   TEXT,
    started_at      TIMESTAMPTZ,
    finished_at     TIMESTAMPTZ,
    next_revisit_at TIMESTAMPTZ,
    triggered_by    UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_kb_idx
    ON kb_ingestion_jobs (knowledge_base_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_due_idx
    ON kb_ingestion_jobs (next_revisit_at)
    WHERE status = 'COMPLETED' AND revisit_cron IS NOT NULL;
CREATE INDEX IF NOT EXISTS kb_ingestion_jobs_running_idx
    ON kb_ingestion_jobs (status, created_at)
    WHERE status IN ('QUEUED','RUNNING');

-- Per-document state inside a KB. Survives across runs so the diff
-- engine can see "this doc was here last time but the source 404s now,
-- so it's a removal".
CREATE TABLE IF NOT EXISTS kb_documents_state (
    knowledge_base_id UUID NOT NULL,
    -- Stable id from the source (Notion page id, Drive file id, URL).
    source_doc_id   TEXT NOT NULL,
    -- Hash of the canonical body — drives change detection.
    content_sha256  TEXT NOT NULL,
    last_seen_in_job_id UUID NOT NULL REFERENCES kb_ingestion_jobs(id) ON DELETE CASCADE,
    last_embedded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (knowledge_base_id, source_doc_id)
);

CREATE INDEX IF NOT EXISTS kb_documents_state_kb_idx
    ON kb_documents_state (knowledge_base_id);
