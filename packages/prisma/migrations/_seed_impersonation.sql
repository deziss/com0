-- Tenant impersonation sessions.
--
-- Super-admin support engineers occasionally need to debug an issue by
-- looking at a tenant's data through the dashboard's normal lens. We
-- gate this carefully:
--
--   • SUPERADMIN role required (the platform's, not the tenant's).
--   • Auto-expires after 60 minutes by default.
--   • Read-only by default; write access is opt-in per session and
--     surfaces an extra warning bar in the dashboard.
--   • Every API request made under an impersonation token is tagged
--     with the row id, so the audit log proves which support engineer
--     did what.
--
-- This table is the system-of-record for "who's currently impersonating
-- whom"; the dashboard renders an alert bar to anyone with admin role
-- in the impersonated tenant ("a Com0 support engineer is currently
-- viewing your account").

CREATE TABLE IF NOT EXISTS impersonation_sessions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The platform-level operator (Com0 employee), not a tenant member.
    operator_id     UUID NOT NULL,
    operator_email  CITEXT NOT NULL,
    -- The tenant the operator is impersonating *into*.
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Justification — required at session creation; visible to the tenant.
    reason          TEXT NOT NULL,
    -- Linked support ticket for trail (Linear / Jira / Zendesk id).
    ticket_ref      TEXT,
    -- Permission scope.
    write_access    BOOLEAN NOT NULL DEFAULT FALSE,
    -- TTL.
    expires_at      TIMESTAMPTZ NOT NULL,
    revoked_at      TIMESTAMPTZ,
    revoked_by      UUID,
    -- Throughout the session we count requests so the audit log shows
    -- "operator made N writes against tenant X".
    request_count   BIGINT NOT NULL DEFAULT 0,
    write_count     BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS impersonation_sessions_tenant_active_idx
    ON impersonation_sessions (tenant_id, expires_at)
    WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS impersonation_sessions_operator_idx
    ON impersonation_sessions (operator_id, created_at DESC);
