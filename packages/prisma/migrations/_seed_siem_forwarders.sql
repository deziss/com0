-- SIEM forwarders — push audit events to a customer's SOC stack.
--
-- Pull-based export covers DSR + occasional evidence pulls; SOC teams
-- want continuous tail-the-log streaming. We ship a forwarder per
-- tenant that reads `audit_events` from a watermark and POSTs CEF or
-- LEEF lines to the customer's collector (HTTPS endpoint or syslog
-- relay sidecar). The watermark is per-forwarder so a flaky endpoint
-- can catch up without losing rows.
--
-- We store a hashed "shared secret" the customer's collector verifies
-- against; the forwarder signs each batch with HMAC-SHA256 over the
-- raw body so the collector can detect tampering in transit.

CREATE TABLE IF NOT EXISTS siem_forwarders (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'CEF' (ArcSight, Splunk CIM) | 'LEEF' (QRadar) | 'JSON' (generic).
    format          TEXT NOT NULL CHECK (format IN ('CEF','LEEF','JSON')),
    -- 'HTTPS' (POST batches) | 'SYSLOG_TLS' (line-per-event over TCP+TLS).
    transport       TEXT NOT NULL CHECK (transport IN ('HTTPS','SYSLOG_TLS')),
    endpoint        TEXT NOT NULL,
    -- Hashed shared secret. The forwarder uses the cleartext to HMAC-
    -- sign batches; we never need it back, only on the wire.
    secret_hash     TEXT NOT NULL,
    -- Optional: filter to a subset of actions / resource types. The
    -- forwarder skips rows that don't match.
    action_prefix   TEXT,
    resource_type   TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Watermark: highest (created_at, id) we've shipped. Tuple-cursor
    -- so we don't double-send rows that share a millisecond timestamp.
    cursor_at       TIMESTAMPTZ,
    cursor_id       UUID,
    last_success_at TIMESTAMPTZ,
    last_failure_at TIMESTAMPTZ,
    last_failure_reason TEXT,
    -- Backoff state: count of consecutive failures; reset on success.
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS siem_forwarders_tenant_idx
    ON siem_forwarders (tenant_id, enabled);
-- Worker sweep order: stale enabled forwarders first.
CREATE INDEX IF NOT EXISTS siem_forwarders_sweep_idx
    ON siem_forwarders (enabled, last_success_at NULLS FIRST);
