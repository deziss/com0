-- Dead-letter queue viewer.
--
-- Every channel dispatcher (email, SMS, WhatsApp, etc.) moves permanently-
-- failed messages into a DLQ row here rather than discarding them silently.
-- Operators can browse the queue, inspect failure reasons, retry individual
-- messages (which re-enqueues them with a fresh dispatch attempt), or
-- discard them (writes an audit event + marks the row so it's excluded from
-- counts but kept for 30-day forensics).
--
-- We store a *normalised* DLQ row regardless of the underlying broker
-- (RabbitMQ DLX, Kafka topic, in-process retry exhaustion) so the UI
-- presents a single surface. Each channel's dispatcher writes here instead
-- of the broker-native DLQ.

CREATE TABLE IF NOT EXISTS dlq_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The channel that failed.
    channel         TEXT NOT NULL,
    -- Originating message id from the messages table.
    message_id      UUID,
    -- Idempotency key from the original send request.
    idempotency_key TEXT,
    -- Why it ended up in the DLQ.
    failure_reason  TEXT NOT NULL,
    -- The full dispatch attempt log (JSON array of {ts, attempt, error}).
    attempt_log     JSONB NOT NULL DEFAULT '[]',
    -- How many times we retried before giving up.
    attempts        INTEGER NOT NULL DEFAULT 1,
    -- Provider-level error code if the downstream returned one.
    provider_error_code TEXT,
    provider_error_msg  TEXT,
    -- Original dispatch payload for re-queue.
    payload_json    JSONB NOT NULL,
    -- 'PENDING' | 'RETRYING' | 'RETRIED_OK' | 'DISCARDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','RETRYING','RETRIED_OK','DISCARDED')),
    retried_at      TIMESTAMPTZ,
    retried_by      UUID,
    discarded_at    TIMESTAMPTZ,
    discarded_by    UUID,
    discard_reason  TEXT,
    enqueued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS dlq_messages_tenant_pending_idx
    ON dlq_messages (tenant_id, status, enqueued_at DESC);
CREATE INDEX IF NOT EXISTS dlq_messages_channel_idx
    ON dlq_messages (tenant_id, channel, status);
CREATE INDEX IF NOT EXISTS dlq_messages_message_id_idx
    ON dlq_messages (message_id) WHERE message_id IS NOT NULL;
-- Sweep index for 30-day retention.
CREATE INDEX IF NOT EXISTS dlq_messages_sweep_idx
    ON dlq_messages (enqueued_at);
