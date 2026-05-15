-- Number Masking / Proxy sessions.
--
-- A proxy session lets two parties (e.g., a rideshare driver + rider)
-- exchange SMS or calls without seeing each other's real number. Each
-- party gets the same proxy phone number; the platform routes inbound
-- messages to the *other* party based on the sender.
--
-- One row per active session. Inbound mapping is keyed by
-- (proxy_number, party_a OR party_b → counterpart). The dispatcher
-- queries this table on every inbound message routed at the proxy
-- number; the table is small (one row per active conversation) so a
-- Postgres lookup is fine.
--
-- Sessions auto-expire at `expires_at`; a sweeper drops expired rows
-- after a 7-day retention window so the audit trail outlives the
-- conversation.

CREATE TABLE IF NOT EXISTS proxy_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    proxy_number    TEXT NOT NULL,                       -- E.164 of the platform-owned number
    party_a_id      TEXT NOT NULL,                       -- caller-supplied identifier
    party_a_number  TEXT NOT NULL,                       -- E.164 of party A's real phone
    party_b_id      TEXT NOT NULL,
    party_b_number  TEXT NOT NULL,
    label           TEXT,                                 -- "ride 12345" — optional, for ops
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE','EXPIRED','TERMINATED')),
    expires_at      TIMESTAMPTZ NOT NULL,
    record_audio    BOOLEAN NOT NULL DEFAULT FALSE,       -- voice recording opt-in
    metadata_json   JSONB,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    terminated_at   TIMESTAMPTZ
);

-- Indexes — every inbound at the proxy number does a lookup keyed on
-- (proxy_number, real-sender-number). Two indexes so either side hits.
CREATE INDEX IF NOT EXISTS proxy_sessions_route_a_idx
    ON proxy_sessions (proxy_number, party_a_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_route_b_idx
    ON proxy_sessions (proxy_number, party_b_number, status);
CREATE INDEX IF NOT EXISTS proxy_sessions_expires_idx
    ON proxy_sessions (expires_at)
    WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS proxy_sessions_tenant_idx
    ON proxy_sessions (tenant_id, project_id, created_at DESC);

-- A small append-only event log per session so the dashboard can show
-- "messages exchanged" + "calls placed" without scanning the messages
-- table for the proxy number.
CREATE TABLE IF NOT EXISTS proxy_session_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id      UUID NOT NULL REFERENCES proxy_sessions(id) ON DELETE CASCADE,
    direction       TEXT NOT NULL CHECK (direction IN ('A_TO_B','B_TO_A')),
    kind            TEXT NOT NULL CHECK (kind IN ('SMS','CALL')),
    bytes           INT,                                  -- SMS body length / call seconds
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS proxy_session_events_session_idx
    ON proxy_session_events (session_id, occurred_at DESC);
