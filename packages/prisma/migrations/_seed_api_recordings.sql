-- API request/response recordings for debugging.
--
-- When a customer says "we sent the request and got a weird response",
-- support needs to see the actual bytes. We capture a sampled stream
-- of API calls per tenant — full request line, sanitized headers,
-- request body (with PII redaction applied), response status + body —
-- retained for a short TTL.
--
-- This is intentionally NOT a replacement for audit-events. Audit is
-- the source of truth for "what action did the user take" — recordings
-- are diagnostic byte-level captures with a tight retention (default
-- 24h) and aggressive sampling (default 1%). The redacted_body field
-- strips secret-looking material before persistence.

CREATE TABLE IF NOT EXISTS api_recordings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- The API key prefix that authenticated the request. We never store
    -- the secret half.
    api_key_prefix  TEXT,
    -- 'GET', 'POST', etc.
    method          TEXT NOT NULL,
    path            TEXT NOT NULL,
    query_string    TEXT,
    -- Whitelisted headers as a JSON object (e.g., user-agent, idempotency-key).
    request_headers JSONB NOT NULL DEFAULT '{}',
    request_body    TEXT,
    response_status INTEGER NOT NULL,
    response_headers JSONB NOT NULL DEFAULT '{}',
    response_body   TEXT,
    -- Time taken to handle the request, end-to-end.
    duration_ms     INTEGER NOT NULL,
    -- Source IP (sanitized to /24 for retention) and request id for
    -- cross-referencing logs.
    client_ip       INET,
    request_id      TEXT,
    -- Trace correlator from OpenTelemetry.
    trace_id        TEXT,
    -- 'OK' | 'ERROR' (>=500) | 'CLIENT_ERROR' (4xx).
    outcome         TEXT NOT NULL CHECK (outcome IN ('OK','CLIENT_ERROR','ERROR')),
    captured_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_recordings_tenant_idx
    ON api_recordings (tenant_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS api_recordings_request_id_idx
    ON api_recordings (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS api_recordings_errors_idx
    ON api_recordings (tenant_id, outcome, captured_at DESC)
    WHERE outcome <> 'OK';

-- Per-tenant sampling + retention config. Defaults are conservative
-- so storage doesn't explode for chatty tenants.
CREATE TABLE IF NOT EXISTS api_recording_config (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    -- 0..10000 = basis-point sampling rate (default 100 = 1%).
    sample_rate_bps INTEGER NOT NULL DEFAULT 100
        CHECK (sample_rate_bps BETWEEN 0 AND 10000),
    -- Always-on capture for failures regardless of sampling.
    capture_all_errors BOOLEAN NOT NULL DEFAULT TRUE,
    retention_hours INTEGER NOT NULL DEFAULT 24
        CHECK (retention_hours BETWEEN 1 AND 168),
    redact_body_keys TEXT[] NOT NULL DEFAULT
        ARRAY['password','secret','token','authorization','api_key','client_secret']::TEXT[],
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
