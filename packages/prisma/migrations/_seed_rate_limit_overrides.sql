-- Per-tenant rate-limit overrides.
--
-- Default rate limits live in the Plan tier; the gateway honors them
-- without consulting the database. But enterprise customers
-- frequently need tier-mismatched limits — a Starter customer doing
-- a one-day campaign blast, a Business customer with a Black Friday
-- traffic spike, a tenant under abuse investigation that needs a
-- harder cap.
--
-- This table is the override store. The gateway loads enabled rows
-- on a 60s tick; misses fall through to the plan default.
--
-- Scope axes (any combination):
--
--   • tenant_id          — required. The override always applies to
--                          a single tenant.
--   • project_id         — narrow further to one project.
--   • channel            — narrow to one channel (EMAIL/SMS/etc).
--   • endpoint_pattern   — match an HTTP route prefix (e.g.,
--                          "/v1/.../messages"). Useful for capping a
--                          single noisy endpoint without throttling
--                          the whole project.

CREATE TABLE IF NOT EXISTS rate_limit_overrides (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID,                                     -- null = whole tenant
    channel         TEXT,                                     -- null = all channels
    endpoint_pattern TEXT,                                    -- null = all endpoints
    -- Per-second + per-minute caps. The gateway applies the *more
    -- restrictive* of plan-default vs override.
    rps             INT,
    rpm             INT,
    -- Optional ceiling on bursts.
    burst           INT,
    reason          TEXT NOT NULL,                            -- "Black Friday capacity grant"
    expires_at      TIMESTAMPTZ,                              -- null = open-ended
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS rate_limit_overrides_tenant_idx
    ON rate_limit_overrides (tenant_id, enabled, expires_at);
