-- API key activity log.
--
-- One row per API request bucket — we don't write a row per request
-- (way too hot), we aggregate at minute granularity per (key, ip) so
-- a busy key generates ~1440 rows/day instead of millions.
--
-- The bucket counter is incremented by the gateway on every request
-- via INSERT ... ON CONFLICT, which keeps the write path single-row
-- atomic.
--
-- Retention is 90 days; older rows roll into a daily summary that
-- lives on the api_keys row itself (`stats_json`).

CREATE TABLE IF NOT EXISTS apikey_activity_buckets (
    api_key_id      UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    -- Minute-truncated UTC timestamp.
    bucket_at       TIMESTAMPTZ NOT NULL,
    ip              INET,
    country_code    TEXT,
    user_agent      TEXT,
    -- Counters for the bucket.
    request_count   BIGINT NOT NULL DEFAULT 0,
    error_count     BIGINT NOT NULL DEFAULT 0,
    bytes_in        BIGINT NOT NULL DEFAULT 0,
    bytes_out       BIGINT NOT NULL DEFAULT 0,
    -- Per-bucket worst-case status code, useful for the timeline UI.
    last_status     INT,
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (api_key_id, bucket_at, ip, user_agent)
);

CREATE INDEX IF NOT EXISTS apikey_activity_buckets_recent_idx
    ON apikey_activity_buckets (api_key_id, bucket_at DESC);
CREATE INDEX IF NOT EXISTS apikey_activity_buckets_ip_idx
    ON apikey_activity_buckets (api_key_id, ip);
