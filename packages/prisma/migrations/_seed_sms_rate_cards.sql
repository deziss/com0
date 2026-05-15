-- SMS rate cards + least-cost routing (LCR).
--
-- Every SMS provider (Twilio, Vonage, MessageBird, Plivo, etc.) has a
-- per-destination-country rate sheet. For a given destination country
-- the cheapest provider can vary by 5–40%; routing to whoever's cheapest
-- (while respecting deliverability and compliance) is real money saved.
--
-- Two layers:
--
--   sms_rate_cards         — the price-and-deliverability sheet, one row
--                            per (provider, mcc_mnc OR country, source-type)
--                            tuple. Updated from carrier portals (mostly
--                            manual, sometimes via provider API).
--   sms_routing_decisions  — pre-computed best-provider-per-destination
--                            cache. Refreshed every time a rate card row
--                            changes; dispatcher reads this cache for
--                            sub-millisecond routing decisions instead of
--                            recomputing on every send.
--
-- Tie-break order when costs equal: provider with higher recent delivery
-- rate wins (joined from provider_health table at refresh time).

CREATE TABLE IF NOT EXISTS sms_rate_cards (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider            TEXT NOT NULL,           -- 'twilio'|'vonage'|'messagebird'|...
    -- Either country-level or carrier-level. carrier_mccmnc takes precedence
    -- over country when both rows exist.
    country_code        TEXT,                    -- ISO-3166 alpha-2 e.g. 'US'
    carrier_mccmnc      TEXT,                    -- e.g. '310410' for AT&T US
    -- 'MARKETING'|'OTP'|'TRANSACTIONAL'|'ALL' — some providers price by traffic
    -- type (especially in India and LatAm).
    traffic_type        TEXT NOT NULL DEFAULT 'ALL'
        CHECK (traffic_type IN ('MARKETING','OTP','TRANSACTIONAL','ALL')),
    -- Direction. Most rate cards are OUTBOUND; inbound is often free but
    -- some toll-free numbers charge per inbound segment.
    direction           TEXT NOT NULL DEFAULT 'OUTBOUND'
        CHECK (direction IN ('OUTBOUND','INBOUND')),
    -- Price per message segment in micro-units of currency_code (avoids float).
    -- 7500 in 'USD' = $0.0075.
    price_micros        BIGINT NOT NULL CHECK (price_micros >= 0),
    currency_code       TEXT NOT NULL DEFAULT 'USD',
    -- Optional per-segment surcharge for unicode/UCS-2 messages.
    unicode_surcharge_micros BIGINT NOT NULL DEFAULT 0,
    -- Deliverability hint (0–1). Used as tie-breaker. Manually maintained
    -- or computed from provider_health observations.
    deliverability_hint NUMERIC(4,3),
    effective_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    effective_until     TIMESTAMPTZ,
    source              TEXT,                    -- 'manual'|'provider_api'|'csv_import'
    notes               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Either country_code or carrier_mccmnc must be present (not both null).
    CHECK (country_code IS NOT NULL OR carrier_mccmnc IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sms_rate_cards_country_idx
    ON sms_rate_cards (country_code, traffic_type, direction, effective_from DESC);
CREATE INDEX IF NOT EXISTS sms_rate_cards_mccmnc_idx
    ON sms_rate_cards (carrier_mccmnc, traffic_type, direction, effective_from DESC)
    WHERE carrier_mccmnc IS NOT NULL;
CREATE INDEX IF NOT EXISTS sms_rate_cards_provider_idx
    ON sms_rate_cards (provider, effective_from DESC);

CREATE TABLE IF NOT EXISTS sms_routing_decisions (
    -- Composite key: who we're routing to.
    country_code        TEXT NOT NULL,
    carrier_mccmnc      TEXT NOT NULL DEFAULT '',  -- '' if country-only
    traffic_type        TEXT NOT NULL,
    -- Ordered provider preference for this destination (cheapest first).
    -- Stored as JSONB array of {provider, priceMicros, currency, deliverabilityHint}.
    providers           JSONB NOT NULL,
    -- When this decision was last refreshed. Stale decisions are recomputed
    -- by a daily background job.
    refreshed_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (country_code, carrier_mccmnc, traffic_type)
);
CREATE INDEX IF NOT EXISTS sms_routing_decisions_refresh_idx
    ON sms_routing_decisions (refreshed_at);

-- Per-tenant overrides. Some enterprise customers BYO their own Twilio
-- subaccount or refuse to use a particular provider (e.g. compliance).
-- The router consults this first before falling back to the global table.
CREATE TABLE IF NOT EXISTS sms_routing_overrides (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    country_code        TEXT,                    -- nullable = all countries
    -- 'ALLOW' = force this provider; 'DENY' = skip this provider.
    mode                TEXT NOT NULL CHECK (mode IN ('ALLOW','DENY','PIN')),
    provider            TEXT NOT NULL,
    priority            INTEGER NOT NULL DEFAULT 100,
    reason              TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sms_routing_overrides_tenant_idx
    ON sms_routing_overrides (tenant_id, project_id, country_code, priority);
