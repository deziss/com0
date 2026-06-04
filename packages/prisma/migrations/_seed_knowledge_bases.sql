-- Knowledge bases: RAG stores the AI plane embeds and queries.
-- Control plane owns metadata + ingest job lifecycle; vector writes live
-- in the AI plane (Qdrant / pgvector / Weaviate).

CREATE TABLE knowledge_bases (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  name            VARCHAR(80)   NOT NULL,
  description     VARCHAR(280),
  embed_model     VARCHAR(80)   NOT NULL DEFAULT 'bge-large-en-v1.5',
  embed_dims      INT           NOT NULL DEFAULT 1024,
  vector_store    VARCHAR(40)   NOT NULL DEFAULT 'qdrant'
                                CHECK (vector_store IN ('qdrant','pgvector','weaviate')),
  status          VARCHAR(20)   NOT NULL DEFAULT 'PROVISIONING'
                                CHECK (status IN ('PROVISIONING','READY','ERROR','DELETING')),
  doc_count       INT           NOT NULL DEFAULT 0,
  chunk_count     INT           NOT NULL DEFAULT 0,
  last_ingest_at  TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

CREATE INDEX ON knowledge_bases (tenant_id, project_id) WHERE deleted_at IS NULL;
CREATE INDEX ON knowledge_bases (tenant_id, status)      WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE knowledge_documents (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  knowledge_base_id UUID          NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  source            VARCHAR(20)   NOT NULL
                                  CHECK (source IN
                                    ('UPLOAD','URL','NOTION','CONFLUENCE',
                                     'GDRIVE','SLACK_EXPORT','S3','WEBHOOK')),
  title             VARCHAR(255),
  uri               TEXT,
  content_type      VARCHAR(100),
  byte_size         BIGINT,
  ingest_status     VARCHAR(20)   NOT NULL DEFAULT 'PENDING'
                                  CHECK (ingest_status IN
                                    ('PENDING','PROCESSING','READY','ERROR','DELETED')),
  chunk_count       INT           NOT NULL DEFAULT 0,
  error_message     TEXT,
  metadata_json     JSONB,
  ingested_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON knowledge_documents (knowledge_base_id, ingest_status);
CREATE INDEX ON knowledge_documents (knowledge_base_id, created_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE knowledge_search_logs (
  id                UUID          DEFAULT gen_random_uuid(),
  knowledge_base_id UUID          NOT NULL,
  query_text        TEXT          NOT NULL,
  top_k             SMALLINT      NOT NULL DEFAULT 5,
  result_count      SMALLINT      NOT NULL DEFAULT 0,
  latency_ms        INT,
  caller_type       VARCHAR(40),  -- 'agent' | 'api' | 'dashboard'
  searched_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  PRIMARY KEY (id, searched_at)
) PARTITION BY RANGE (searched_at);

CREATE TABLE knowledge_search_logs_default
  PARTITION OF knowledge_search_logs DEFAULT;

CREATE INDEX ON knowledge_search_logs (knowledge_base_id, searched_at DESC);
CREATE INDEX ON knowledge_search_logs (searched_at DESC);
