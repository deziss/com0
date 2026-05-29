-- Webhook delivery replay.
--
-- `webhook-deliveries` records every outbound webhook attempt. Customers
-- regularly ask "we had an outage on our side from 14:00–15:30 — can
-- you re-deliver the events you sent during that window?". Manual one-
-- off replays are fine via the existing module; this surface is the
-- *job* for batched replays:
--
--   • The operator selects a webhook + a time range + optional event
--     filter, and we create a replay_jobs row.
--   • A worker streams matching webhook_deliveries through the same
--     dispatcher pipeline, but marked with `X-Com0-Replay: true` so
--     the customer can dedupe.
--   • Each replayed delivery gets its own row in webhook_deliveries
--     (so the original timeline isn't mutated) plus a back-pointer to
--     the job + the original delivery id.

CREATE TABLE IF NOT EXISTS webhook_replay_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    webhook_id      UUID NOT NULL,
    -- Time window the replay covers (filters by original delivery's
    -- created_at).
    range_start     TIMESTAMPTZ NOT NULL,
    range_end       TIMESTAMPTZ NOT NULL,
    -- Optional event-topic filter (e.g. 'message.delivered').
    topic_filter    TEXT,
    -- Optional: replay only deliveries that originally failed (non-2xx).
    failures_only   BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED')),
    total_candidates BIGINT NOT NULL DEFAULT 0,
    delivered       BIGINT NOT NULL DEFAULT 0,
    failed          BIGINT NOT NULL DEFAULT 0,
    -- Cursor for worker resume; tuple (created_at, id) of last delivery
    -- shipped during this job.
    cursor_at       TIMESTAMPTZ,
    cursor_id       UUID,
    triggered_by    UUID,
    reason          TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webhook_replay_jobs_state_idx
    ON webhook_replay_jobs (state, created_at);
CREATE INDEX IF NOT EXISTS webhook_replay_jobs_tenant_idx
    ON webhook_replay_jobs (tenant_id, created_at DESC);

-- Map each replayed delivery back to the job + original. We don't add
-- columns to the existing webhook_deliveries table — instead this
-- mapping table joins after the fact, so callers that don't care about
-- replays don't see clutter.
CREATE TABLE IF NOT EXISTS webhook_replay_attempts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id          UUID NOT NULL REFERENCES webhook_replay_jobs(id) ON DELETE CASCADE,
    -- The original delivery being replayed.
    original_delivery_id UUID NOT NULL,
    -- The new delivery row we created during the replay.
    replay_delivery_id UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS webhook_replay_attempts_job_idx
    ON webhook_replay_attempts (job_id);
CREATE INDEX IF NOT EXISTS webhook_replay_attempts_original_idx
    ON webhook_replay_attempts (original_delivery_id);
