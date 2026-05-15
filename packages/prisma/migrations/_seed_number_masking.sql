-- Number masking proxy — Uber-style anonymized two-party conversations.
--
-- Use case: a marketplace (food delivery, ride-share, classifieds) wants
-- the buyer and seller to be able to call/text each other WITHOUT
-- sharing personal numbers. We allocate a proxy number; calls to it
-- forward to the other party, with the proxy as caller-ID.
--
-- Lifecycle:
--   1. Marketplace creates a Session with (partyA, partyB, expiresAt).
--   2. We allocate a proxy number from the pool — preferring one not used
--      between this pair recently (so an old session's leftover SMS
--      doesn't surface in the new conversation).
--   3. Both parties dial the proxy. The voice/SMS dispatcher looks up
--      the session by (proxy_number, calling_party) and bridges to the
--      other party. Inbound to the proxy from a NON-participant rejects.
--   4. At expiresAt the session moves EXPIRED and the proxy returns to
--      the pool. The full message_log is retained for the configured
--      retention window for support/dispute resolution.
--
-- This is a regulated product in some jurisdictions; we record consent
-- (party A and B knew their contact info was being masked) at creation.

CREATE TABLE IF NOT EXISTS proxy_pool_numbers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone_number    TEXT NOT NULL UNIQUE,        -- E.164
    country_code    TEXT NOT NULL,
    capabilities    TEXT[] NOT NULL DEFAULT '{}',  -- e.g. ['SMS','VOICE','MMS']
    -- 'AVAILABLE' | 'IN_USE' | 'COOLDOWN' (recently used; can't recycle yet)
    --   | 'RETIRED'
    status          TEXT NOT NULL DEFAULT 'AVAILABLE'
        CHECK (status IN ('AVAILABLE','IN_USE','COOLDOWN','RETIRED')),
    -- When the most-recent session that used this number ended; used for
    -- cooldown gating so we don't recycle too aggressively.
    last_released_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_pool_status_idx
    ON proxy_pool_numbers (status, country_code, last_released_at NULLS FIRST);

CREATE TABLE IF NOT EXISTS proxy_sessions_v2 (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- Pool number assigned to this session.
    proxy_number_id UUID NOT NULL REFERENCES proxy_pool_numbers(id) ON DELETE RESTRICT,
    proxy_number    TEXT NOT NULL,            -- denormalized for fast dispatcher lookup
    -- Party identifiers — opaque strings the marketplace assigns
    -- (could be a user-id, an order-id, anything).
    party_a_ref     TEXT NOT NULL,
    party_a_number  TEXT NOT NULL,            -- the real number we'll bridge to
    party_b_ref     TEXT NOT NULL,
    party_b_number  TEXT NOT NULL,
    -- Recording opt-in flag. Per-jurisdiction one-party / two-party
    -- consent rules apply; the marketplace asserts it.
    record_calls    BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'ACTIVE' | 'EXPIRED' | 'TERMINATED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','EXPIRED','TERMINATED')),
    -- TTL — session auto-expires here. Common: 30 days for marketplace
    -- order completion + dispute window.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Optional: end early when both parties have confirmed delivery.
    terminated_at   TIMESTAMPTZ,
    termination_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_active_idx
    ON proxy_sessions_v2 (status, expires_at)
    WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_proxy_idx
    ON proxy_sessions_v2 (proxy_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_v2_tenant_idx
    ON proxy_sessions_v2 (tenant_id, project_id, created_at DESC);

-- Per-leg log — every call leg / SMS in the session. Compliance auditors
-- + customer disputes both read this. Retained 90d default, configurable.
CREATE TABLE IF NOT EXISTS proxy_session_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID NOT NULL REFERENCES proxy_sessions_v2(id) ON DELETE CASCADE,
    -- 'SMS' | 'VOICE' | 'MMS' | 'BLOCKED' (3rd-party tried to reach proxy)
    event_kind      TEXT NOT NULL,
    direction       TEXT NOT NULL CHECK (direction IN ('A_TO_B','B_TO_A','OUTSIDER')),
    from_number     TEXT,
    to_number       TEXT,
    duration_sec    INTEGER,
    -- Body is encrypted at rest with the tenant DEK when stored.
    body_enc        TEXT,
    recording_key   TEXT,
    -- 'BRIDGED' | 'REJECTED' | 'FAILED'
    outcome         TEXT NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS proxy_session_events_session_idx
    ON proxy_session_events (session_id, occurred_at DESC);
