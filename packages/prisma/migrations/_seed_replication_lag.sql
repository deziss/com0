-- Replication lag monitor — per-region, per-stream.
--
-- Multi-region SaaS has *many* replication streams: Postgres logical
-- replication to read replicas (per region), Citus distributed shard
-- replication, ClickHouse materialized-view lag, Kafka mirror-maker
-- topic lag, Debezium CDC, Pulsar geo-replication, S3 cross-region
-- replication. Each has its own way to read "how far behind am I?" and
-- failing over without checking lag is how you lose minutes of data.
--
-- This table is the unified rollup: every replication stream publishes
-- a sample here every 30s; the worker that orchestrates failover reads
-- it to make the cut-over decision. We also alert when lag exceeds
-- per-stream thresholds (e.g., Postgres replica >10s, Kafka topic >60s).

CREATE TABLE IF NOT EXISTS replication_lag_samples (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    stream_id       TEXT NOT NULL,
    -- Where the data is flowing from / to. 'us-east-1' -> 'eu-west-1' etc.
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL,
    -- 'POSTGRES','CITUS','CLICKHOUSE','KAFKA','PULSAR','DEBEZIUM','S3'.
    stream_type     TEXT NOT NULL,
    -- Whatever unit each stream reports — we store both seconds (for
    -- alerting) and a `raw_metric` jsonb (for the per-stream native
    -- representation, e.g., Postgres `replay_lag` interval, Kafka offset
    -- delta, ClickHouse part-merge time).
    lag_seconds     DOUBLE PRECISION NOT NULL,
    raw_metric      JSONB,
    sampled_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS replication_lag_samples_stream_idx
    ON replication_lag_samples (stream_id, sampled_at DESC);
CREATE INDEX IF NOT EXISTS replication_lag_samples_sweep_idx
    ON replication_lag_samples (sampled_at);
CREATE INDEX IF NOT EXISTS replication_lag_samples_target_recent_idx
    ON replication_lag_samples (target_region, sampled_at DESC);

-- Stream config + threshold. One row per stream we track.
CREATE TABLE IF NOT EXISTS replication_streams (
    id              TEXT PRIMARY KEY,                      -- e.g. 'pg-us-east-1-to-eu-west-1'
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL,
    stream_type     TEXT NOT NULL,
    description     TEXT,
    -- Failover decision threshold in seconds. Once lag exceeds this for
    -- >threshold_breach_seconds, we page; the orchestrator reads this
    -- field to decide if a region is failover-safe.
    warn_lag_seconds DOUBLE PRECISION NOT NULL DEFAULT 5,
    page_lag_seconds DOUBLE PRECISION NOT NULL DEFAULT 30,
    threshold_breach_seconds INTEGER NOT NULL DEFAULT 60,
    -- Optional: a Slack channel + on-call rotation to page.
    alert_target    TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
