-- Recipient engagement scoring.
--
-- For every contact, we maintain a rolling 0..100 engagement score from
-- their interaction history: sends, opens, clicks, replies, opt-outs,
-- bounces. The score drives:
--
--   • Sender-list hygiene: never email contacts with score <10 — they're
--     dead weight that drags down deliverability metrics.
--   • Reactivation campaigns: target the 10..30 bucket with win-back
--     messaging.
--   • Segment exclusions: high-frequency campaigns auto-exclude
--     <30 to protect reputation.
--
-- We recompute incrementally — every event for a contact updates the
-- score via the worker. Last-touch timestamp drives decay: long-idle
-- contacts drift toward 0 over time so the score stays current.

CREATE TABLE IF NOT EXISTS contact_engagement_scores (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    score           SMALLINT NOT NULL DEFAULT 50
        CHECK (score BETWEEN 0 AND 100),
    bucket          TEXT NOT NULL DEFAULT 'NEUTRAL'
        CHECK (bucket IN ('CHAMPION','ACTIVE','NEUTRAL','DRIFTING','DEAD')),
    -- Per-event lifetime counters (since contact first emerged). Used
    -- to recompute the score on demand or to debug "why is this score
    -- so low?".
    sends           BIGINT NOT NULL DEFAULT 0,
    delivered       BIGINT NOT NULL DEFAULT 0,
    bounces         BIGINT NOT NULL DEFAULT 0,
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    replies         BIGINT NOT NULL DEFAULT 0,
    opt_outs        BIGINT NOT NULL DEFAULT 0,
    spam_reports    BIGINT NOT NULL DEFAULT 0,
    -- Decay anchor.
    last_engagement_at TIMESTAMPTZ,
    last_send_at    TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, contact_id)
);

CREATE INDEX IF NOT EXISTS contact_engagement_bucket_idx
    ON contact_engagement_scores (tenant_id, bucket);
CREATE INDEX IF NOT EXISTS contact_engagement_score_idx
    ON contact_engagement_scores (tenant_id, score);
