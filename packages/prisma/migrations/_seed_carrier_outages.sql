-- Carrier outage notice board — operator-curated, customer-visible status
-- of upstream provider + downstream carrier health.
--
-- Twilio + competitors are notoriously opaque about *which* downstream
-- carrier is degraded when traffic dips. Customers ask "is it me or them?"
-- and we want to answer that in the dashboard, not by reading our internal
-- incident channel.
--
-- Two row kinds:
--   • PROVIDER outage  — our upstream (Twilio/Sinch/etc.) is degraded.
--   • CARRIER  outage  — a specific destination carrier (AT&T US, Vodafone
--                        DE) is degraded, often regional.
--
-- We populate this table from three sources:
--   1. Manual notices entered by on-call when we see provider issues.
--   2. Auto-detected anomalies from provider_health + sender_health
--      observations (high latency / high failure for one provider).
--   3. Webhook ingestion from upstream status pages (Twilio Statuspage,
--      Vonage Statuspage RSS) — we mirror their advisory to give one
--      consistent surface area.
--
-- The "affected_channels" + "affected_countries" columns let the
-- dispatcher gracefully de-prioritize a degraded path: a SMS to a US
-- AT&T number when AT&T is in DEGRADED state and a healthier provider
-- exists for that route flips to the alternative.

CREATE TABLE IF NOT EXISTS carrier_outages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- 'PROVIDER' (upstream) | 'CARRIER' (downstream)
    kind            TEXT NOT NULL CHECK (kind IN ('PROVIDER','CARRIER')),
    -- Identifier: provider name for PROVIDER, MCCMNC or carrier slug for CARRIER.
    target          TEXT NOT NULL,
    -- Friendly label for the dashboard (e.g. "AT&T Mobility (US)").
    display_label   TEXT NOT NULL,
    -- 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED'
    status          TEXT NOT NULL DEFAULT 'INVESTIGATING'
        CHECK (status IN ('INVESTIGATING','IDENTIFIED','MONITORING','RESOLVED')),
    -- 'OPERATIONAL'|'DEGRADED'|'PARTIAL_OUTAGE'|'MAJOR_OUTAGE'
    severity        TEXT NOT NULL DEFAULT 'DEGRADED'
        CHECK (severity IN ('OPERATIONAL','DEGRADED','PARTIAL_OUTAGE','MAJOR_OUTAGE')),
    affected_channels TEXT[] NOT NULL DEFAULT '{}',  -- ['sms','voice']
    affected_countries TEXT[] NOT NULL DEFAULT '{}', -- ISO-3166 alpha-2
    -- One-paragraph public-facing summary. Markdown ok.
    summary         TEXT NOT NULL,
    -- 'manual' | 'autodetect' | 'mirrored_<upstream>' (provenance).
    source          TEXT NOT NULL DEFAULT 'manual',
    -- For mirrored entries: the upstream's incident id.
    external_ref    TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,
    -- TRUE = visible on the public status page; FALSE = internal-only
    -- (autodetected anomalies start internal until on-call confirms).
    public_visible  BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carrier_outages_active_idx
    ON carrier_outages (status, started_at DESC)
    WHERE status <> 'RESOLVED';
CREATE INDEX IF NOT EXISTS carrier_outages_target_idx
    ON carrier_outages (kind, target, status);
CREATE INDEX IF NOT EXISTS carrier_outages_public_idx
    ON carrier_outages (public_visible, started_at DESC)
    WHERE public_visible = TRUE;

-- Per-update timeline (status page renders this).
CREATE TABLE IF NOT EXISTS carrier_outage_updates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    outage_id       UUID NOT NULL REFERENCES carrier_outages(id) ON DELETE CASCADE,
    -- 'INVESTIGATING' | 'IDENTIFIED' | 'MONITORING' | 'RESOLVED' | 'COMMENT'
    update_kind     TEXT NOT NULL,
    body            TEXT NOT NULL,
    posted_by       UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carrier_outage_updates_outage_idx
    ON carrier_outage_updates (outage_id, created_at DESC);
