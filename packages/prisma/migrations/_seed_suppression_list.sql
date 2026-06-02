-- Project-level channel suppression / opt-out registry.
-- Distinct from email_suppression_entries (which is bounce-handler's email-
-- only table). This table covers every channel and drives the dispatcher
-- pre-send check (Redis-cached; hot path never blocks on Postgres).

CREATE TABLE IF NOT EXISTS suppression_entries (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL,
  project_id    UUID          NOT NULL,
  channel       VARCHAR(20)   NOT NULL
                              CHECK (channel IN
                                ('EMAIL','SMS','WHATSAPP','PUSH','VOICE',
                                 'RCS','IN_APP')),
  identifier    VARCHAR(320)  NOT NULL,   -- email / E.164 / push-token
  reason        VARCHAR(20)   NOT NULL
                              CHECK (reason IN
                                ('MANUAL','OPT_OUT','BOUNCE','COMPLAINT',
                                 'INVALID','COMPLIANCE')),
  note          VARCHAR(280),
  source        VARCHAR(60),              -- 'api' | 'csv-import' | 'opt-out-webhook'
  suppressed_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ,
  removed_at    TIMESTAMPTZ,
  removed_by    VARCHAR(60)
);

-- Unique active entry per identifier+channel per project
CREATE UNIQUE INDEX IF NOT EXISTS suppression_active_unique
  ON suppression_entries (tenant_id, project_id, channel, lower(identifier))
  WHERE removed_at IS NULL;

CREATE INDEX IF NOT EXISTS suppression_entries_tenant_proj_channel_idx ON suppression_entries (tenant_id, project_id, channel, suppressed_at DESC);
CREATE INDEX IF NOT EXISTS suppression_entries_tenant_proj_idx ON suppression_entries (tenant_id, project_id, suppressed_at DESC);
-- Expired entries lookup for sweep
CREATE INDEX IF NOT EXISTS suppression_entries_expires_at_idx ON suppression_entries (expires_at)
  WHERE expires_at IS NOT NULL AND removed_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS suppression_bulk_imports (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID        NOT NULL,
  project_id       UUID        NOT NULL,
  channel          VARCHAR(20) NOT NULL,
  reason           VARCHAR(20) NOT NULL,
  s3_key           TEXT        NOT NULL,
  row_count        INT,
  suppressed_count INT         NOT NULL DEFAULT 0,
  skipped_count    INT         NOT NULL DEFAULT 0,
  status           VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                               CHECK (status IN ('PENDING','PROCESSING','DONE','FAILED')),
  error_message    TEXT,
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS suppression_bulk_imports_status_created_idx ON suppression_bulk_imports (status, created_at)
  WHERE status IN ('PENDING','PROCESSING');
