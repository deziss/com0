-- Outbound webhook delivery attempts (per event per endpoint)
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              UUID DEFAULT gen_random_uuid(),
  webhook_id      UUID NOT NULL,     -- FK to webhooks table
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  event_type      TEXT NOT NULL,
  payload_hash    TEXT NOT NULL,     -- SHA-256 of body; used for dedup + integrity
  attempt_num     INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  response_status INTEGER,
  response_body   TEXT,
  error_msg       TEXT,
  duration_ms     INTEGER,
  next_retry_at   TIMESTAMPTZ,
  delivered_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wd_status_ck CHECK (status IN ('PENDING','SENDING','DELIVERED','FAILED','EXHAUSTED','DISCARDED')),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS webhook_deliveries_default PARTITION OF webhook_deliveries DEFAULT;
CREATE INDEX IF NOT EXISTS wd_webhook_idx      ON webhook_deliveries(webhook_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wd_project_idx      ON webhook_deliveries(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wd_next_retry_idx   ON webhook_deliveries(next_retry_at)
  WHERE status IN ('PENDING','FAILED') AND next_retry_at IS NOT NULL;

-- Delivery events log (one row per HTTP attempt)
CREATE TABLE IF NOT EXISTS webhook_delivery_attempts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id  UUID NOT NULL, -- references webhook_deliveries(id) logically
  attempt_num  INTEGER NOT NULL,
  endpoint_url TEXT NOT NULL,
  request_headers  JSONB NOT NULL DEFAULT '{}',
  response_status  INTEGER,
  response_headers JSONB NOT NULL DEFAULT '{}',
  response_body    TEXT,
  duration_ms      INTEGER,
  error_msg        TEXT,
  attempted_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wda_delivery_idx ON webhook_delivery_attempts(delivery_id, attempt_num);

-- Manual replay queue (for "replay all failed since X" UI action)
CREATE TABLE IF NOT EXISTS webhook_replay_requests (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id      UUID NOT NULL,
  project_id      UUID NOT NULL,
  requested_by    UUID NOT NULL,
  from_time       TIMESTAMPTZ NOT NULL,
  to_time         TIMESTAMPTZ NOT NULL,
  event_types     TEXT[] NOT NULL DEFAULT '{}',
  total_queued    INTEGER,
  total_sent      INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'PENDING',
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT wrr_status_ck CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED'))
);
CREATE INDEX IF NOT EXISTS wrr_webhook_idx ON webhook_replay_requests(webhook_id, created_at DESC);
