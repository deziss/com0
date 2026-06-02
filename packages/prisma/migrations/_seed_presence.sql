-- In-app presence service.
--
-- "Is Alice online right now?" "Is this customer currently typing?" —
-- the in-app chat surface needs both. Presence state is high-volume +
-- short-lived; in production it lives in Redis with TTL-based expiry,
-- but we keep a small Postgres-backed mirror for cross-replica reads
-- when the cache is down and for analytics rollups ("how many MAUs
-- showed up in app this week?").
--
-- Two tables:
--   presence_heartbeats — append-only beat log, retention 24h.
--   presence_state      — latest beat per actor, used for current-state
--                         reads.

CREATE TABLE IF NOT EXISTS presence_state (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id        UUID NOT NULL,
    -- 'USER' (operator in the dashboard) | 'CONTACT' (recipient using
    -- the embedded chat) | 'AGENT' (AI agent).
    actor_kind      TEXT NOT NULL CHECK (actor_kind IN ('USER','CONTACT','AGENT')),
    -- 'ONLINE','IDLE','OFFLINE','TYPING'. TYPING is short-lived and
    -- always scoped to a conversation.
    status          TEXT NOT NULL CHECK (status IN ('ONLINE','IDLE','OFFLINE','TYPING')),
    -- Optional scope: typing is per-conversation; online status is global.
    scope_conversation_id UUID,
    -- Free-form: device id, app version, locale.
    metadata        JSONB NOT NULL DEFAULT '{}',
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS presence_state_actor_scope_ux
    ON presence_state (tenant_id, actor_id, COALESCE(scope_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE INDEX IF NOT EXISTS presence_state_recent_idx
    ON presence_state (tenant_id, last_heartbeat_at DESC);
CREATE INDEX IF NOT EXISTS presence_state_expiry_idx
    ON presence_state (expires_at);
CREATE INDEX IF NOT EXISTS presence_state_actor_idx ON presence_state (tenant_id, actor_id);

CREATE TABLE IF NOT EXISTS presence_heartbeats (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id        UUID NOT NULL,
    actor_kind      TEXT NOT NULL,
    status          TEXT NOT NULL,
    scope_conversation_id UUID,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS presence_heartbeats_sweep_idx
    ON presence_heartbeats (recorded_at);
CREATE INDEX IF NOT EXISTS presence_heartbeats_actor_idx
    ON presence_heartbeats (tenant_id, actor_id, recorded_at DESC);
