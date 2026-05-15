-- Contact preference center.
--
-- Distinct from operator/tenant preferences (preferences table covers that).
-- This is the end-user facing surface: a contact can visit
-- app.com0.dev/prefs/<token> (or a tenant-hosted page at their domain) and
-- manage which channels/topics they want to receive communications on.
--
-- We track three layers:
--
--   preference_center_configs — per-project configuration of the hosted page
--   (title, logo override, allowed channels, custom CSS).
--
--   contact_preferences — the authoritative opt-in/out record per
--   (contact_id, channel, topic). This is what suppressions and send-time
--   filters read before every dispatch.
--
--   preference_tokens — short-lived signed tokens included in every
--   message footer. A contact clicks the link, no login required.

CREATE TABLE IF NOT EXISTS preference_center_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title           TEXT NOT NULL DEFAULT 'Manage your notifications',
    logo_url        TEXT,
    -- Channels the contact can toggle. JSON array of channel strings.
    allowed_channels TEXT[] NOT NULL DEFAULT ARRAY['email','sms','whatsapp','push'],
    -- Topics they can manage. Free-text list defined by the tenant.
    topics          TEXT[] NOT NULL DEFAULT ARRAY['marketing','product','transactional'],
    -- 'FULL' = show all channels + topics; 'UNSUBSCRIBE_ONLY' = just one big
    -- "unsubscribe from all" button. Defaults to FULL.
    mode            TEXT NOT NULL DEFAULT 'FULL'
        CHECK (mode IN ('FULL','UNSUBSCRIBE_ONLY')),
    custom_css      TEXT,
    -- How long a preference token is valid before the link expires.
    token_ttl_hours INTEGER NOT NULL DEFAULT 72,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS preference_center_configs_project_idx
    ON preference_center_configs (project_id);

CREATE TABLE IF NOT EXISTS contact_preferences (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    channel         TEXT NOT NULL,
    topic           TEXT NOT NULL DEFAULT 'all',
    -- 'OPTED_IN' | 'OPTED_OUT' | 'HARD_UNSUBSCRIBE'. HARD_UNSUBSCRIBE
    -- cannot be reversed by the tenant — only the contact can re-opt-in.
    status          TEXT NOT NULL CHECK (status IN ('OPTED_IN','OPTED_OUT','HARD_UNSUBSCRIBE')),
    source          TEXT NOT NULL DEFAULT 'preference_center'
        CHECK (source IN ('preference_center','api','import','inbound_reply','admin')),
    ip_address      TEXT,
    user_agent      TEXT,
    changed_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, contact_id, channel, topic)
);

CREATE INDEX IF NOT EXISTS contact_preferences_contact_idx
    ON contact_preferences (tenant_id, contact_id);
CREATE INDEX IF NOT EXISTS contact_preferences_channel_idx
    ON contact_preferences (tenant_id, channel, status);

CREATE TABLE IF NOT EXISTS preference_tokens (
    token           TEXT PRIMARY KEY,   -- HMAC-signed, URL-safe
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    contact_id      UUID NOT NULL,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    used_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS preference_tokens_contact_idx
    ON preference_tokens (contact_id, expires_at);
-- Sweep expired tokens nightly.
CREATE INDEX IF NOT EXISTS preference_tokens_sweep_idx
    ON preference_tokens (expires_at);
