-- OAuth app registry — third-party apps connecting on behalf of tenants.
--
-- Distinct from `auth.prisma`'s `ApiKey` (server-to-server, no user
-- context) and from `sso/` (workforce identity into the dashboard).
-- This is the "Connect to Salesforce" / "Authorize Zapier" flow: a
-- 3rd-party app registers once globally and tenants grant it scoped
-- access via OAuth 2.0 authorization-code flow.
--
-- Two tables:
--   oauth_apps         — the developer's app registration (global)
--   oauth_grants       — a tenant's authorization of an app + the
--                        refresh-token-backed access pair

CREATE TABLE IF NOT EXISTS oauth_apps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The developer who owns this app. Refers to the same Tenant pool
    -- (most apps are built by Com0 customers integrating into other
    -- customers' tenants).
    owner_tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    homepage_url    TEXT,
    logo_url        TEXT,
    -- Public client id; safe to embed in JS bundles.
    client_id       TEXT NOT NULL UNIQUE,
    -- bcrypt-hashed secret. Cleartext is returned ONCE at creation
    -- and never again — the developer copies it into their secrets
    -- manager. Rotation is a separate flow.
    client_secret_hash TEXT NOT NULL,
    -- HTTPS-only callback URLs. We refuse the authorize step if the
    -- proposed redirect_uri isn't an exact prefix match against one
    -- of these (no scheme/host smuggling).
    redirect_uris   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Comma-separated scope catalog this app may *request*. The actual
    -- scopes granted are still subject to tenant approval per-grant.
    allowed_scopes  TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- 'INTERNAL' (com0-only, listed in trust portal as a 1st-party
    -- integration) | 'VERIFIED' (developer passed our review) | 'COMMUNITY'.
    visibility      TEXT NOT NULL DEFAULT 'COMMUNITY'
        CHECK (visibility IN ('INTERNAL','VERIFIED','COMMUNITY')),
    -- 'ACTIVE' | 'SUSPENDED' (we found abuse) | 'ARCHIVED' (developer
    -- shut it down). Affects whether new grants are allowed and whether
    -- existing grants still authenticate.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','SUSPENDED','ARCHIVED')),
    suspension_reason TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS oauth_apps_owner_idx
    ON oauth_apps (owner_tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_apps_visibility_idx
    ON oauth_apps (visibility, status);

CREATE TABLE IF NOT EXISTS oauth_grants (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    app_id          UUID NOT NULL REFERENCES oauth_apps(id) ON DELETE CASCADE,
    -- The user who clicked "Authorize". The grant survives them leaving
    -- the org (transferred to org ownership) but we keep the audit trail.
    authorized_by   UUID NOT NULL,
    scopes          TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Hashed refresh token. The cleartext is returned to the app at
    -- exchange time; rotation issues a new one.
    refresh_token_hash TEXT NOT NULL,
    refresh_rotated_at TIMESTAMPTZ,
    -- Latest access token's hash + expiry. Short-lived (1h).
    access_token_hash TEXT,
    access_expires_at TIMESTAMPTZ,
    -- Revocation: either side can sever the grant. Once revoked, both
    -- token types stop verifying.
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID,
    revocation_reason TEXT,
    last_used_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, app_id)         -- one grant per (tenant, app)
);

CREATE INDEX IF NOT EXISTS oauth_grants_app_idx
    ON oauth_grants (app_id, created_at DESC);
CREATE INDEX IF NOT EXISTS oauth_grants_tenant_active_idx
    ON oauth_grants (tenant_id, revoked_at);
