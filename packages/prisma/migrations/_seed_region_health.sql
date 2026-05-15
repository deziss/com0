-- Per-region service health rollup.
--
-- Multi-region SaaS pins a tenant to a home region (us-east-1 / eu-west-1 /
-- ap-south-1 / etc.). Each service in each region heartbeats in here; the
-- rollup powers (a) the public status page, (b) the internal "is region X
-- degraded?" dashboard, and (c) the failover playbook's "should we cut over"
-- decision input.
--
-- Two tables:
--
--   region_heartbeats — every service heartbeat, kept for 7 days for
--   trending. Append-only, partitioned-friendly (we drop old rows on a
--   nightly sweep).
--
--   region_service_status — the *latest* heartbeat per (region, service).
--   Cheap lookup for the dashboard. Updated via INSERT … ON CONFLICT.

CREATE TABLE IF NOT EXISTS region_heartbeats (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    region          TEXT NOT NULL,
    service         TEXT NOT NULL,
    -- 'OK' | 'DEGRADED' | 'DOWN'. The reporter classifies based on its own
    -- internal SLO; we don't try to infer here.
    status          TEXT NOT NULL CHECK (status IN ('OK','DEGRADED','DOWN')),
    -- p95 service latency in ms over the heartbeat window. Optional for
    -- services that don't have a meaningful single-number latency.
    latency_p95_ms  INTEGER,
    error_rate_bps  INTEGER,             -- basis points (0..10000) for precision
    inflight_count  INTEGER,
    metadata_json   JSONB,
    reported_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS region_heartbeats_recent_idx
    ON region_heartbeats (region, service, reported_at DESC);
CREATE INDEX IF NOT EXISTS region_heartbeats_sweep_idx
    ON region_heartbeats (reported_at);

CREATE TABLE IF NOT EXISTS region_service_status (
    region          TEXT NOT NULL,
    service         TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('OK','DEGRADED','DOWN')),
    latency_p95_ms  INTEGER,
    error_rate_bps  INTEGER,
    inflight_count  INTEGER,
    metadata_json   JSONB,
    -- Set the first time a service goes non-OK; cleared when it recovers.
    incident_started_at TIMESTAMPTZ,
    last_reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (region, service)
);

CREATE INDEX IF NOT EXISTS region_service_status_status_idx
    ON region_service_status (status);
