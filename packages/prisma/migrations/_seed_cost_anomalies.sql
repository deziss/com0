-- Cost anomaly history.
--
-- One row per (tenant, project, channel, hour) anomaly. The hourly
-- sweep upserts on the unique key so a catch-up run after worker
-- downtime never produces duplicates.

CREATE TABLE IF NOT EXISTS cost_anomalies (
    tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id          UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel             TEXT NOT NULL,
    hour                TIMESTAMPTZ NOT NULL,
    observed_micros     BIGINT NOT NULL,
    baseline_median_micros BIGINT NOT NULL,
    baseline_mad_micros BIGINT NOT NULL,
    z_score             NUMERIC(8, 3) NOT NULL,
    severity            TEXT NOT NULL CHECK (severity IN ('INFO','WARN','CRITICAL')),
    detail              TEXT NOT NULL,
    notified            BOOLEAN NOT NULL DEFAULT FALSE,
    detected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, project_id, channel, hour)
);

CREATE INDEX IF NOT EXISTS cost_anomalies_recent_idx
    ON cost_anomalies (tenant_id, hour DESC);
CREATE INDEX IF NOT EXISTS cost_anomalies_unnotified_idx
    ON cost_anomalies (severity, detected_at)
    WHERE notified = FALSE;
