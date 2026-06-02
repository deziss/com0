-- Transactional outbox: messages that must be published to the event bus.
-- Worker drains PENDING rows and flips them to PUBLISHED.

CREATE TABLE IF NOT EXISTS outbox_messages (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID         NOT NULL,
  project_id       UUID,
  -- Channel this message targets (for filtering / routing)
  channel          VARCHAR(20),
  -- JSON payload to publish (e.g. SendMessage command)
  payload_json     JSONB        NOT NULL DEFAULT '{}',
  -- The domain object type that triggered this outbox row
  source_type      VARCHAR(80)  NOT NULL,
  source_id        UUID         NOT NULL,
  -- Idempotency key — caller-supplied; prevents double-publish on retry
  idempotency_key  VARCHAR(255) UNIQUE,
  status           VARCHAR(20)  NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING','PUBLISHED','FAILED','SKIPPED')),
  error_message    TEXT,
  attempts         INT          NOT NULL DEFAULT 0,
  published_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outbox_pending_idx
  ON outbox_messages (status, created_at ASC)
  WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS outbox_tenant_idx
  ON outbox_messages (tenant_id, created_at DESC);
