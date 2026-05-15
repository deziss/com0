-- Deploy hooks — receive CI/CD deploy events from GitHub/GitLab/Vercel/etc.
--
-- Customers integrate their CI pipeline with Com0 via a registered
-- incoming webhook. On every successful deploy they POST the event here;
-- we record it and can trigger configurable actions:
--
--   • Auto-disable/re-enable channels during a maintenance window.
--   • Emit a "deployment" audit entry so operators can correlate a
--     message-delivery regression with "the deploy at 14:32".
--   • Notify a Slack channel (or a Com0 channel — dogfood it).
--   • Invalidate the suppression-list cache (common after a DB migration).
--
-- The hook is verified via HMAC-SHA256 over the raw request body using a
-- per-registration secret (same signing convention as our outbound
-- webhooks so customers can use our SDK's verifyWebhook() helper).

CREATE TABLE IF NOT EXISTS deploy_hooks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'GITHUB' | 'GITLAB' | 'VERCEL' | 'BITBUCKET' | 'GENERIC'
    source          TEXT NOT NULL CHECK (
        source IN ('GITHUB','GITLAB','VERCEL','BITBUCKET','GENERIC')),
    -- HMAC-SHA256 signing secret (hashed at rest).
    secret_hash     TEXT NOT NULL,
    -- Optional comma-separated list of events to accept, e.g.
    -- "deployment.created,deployment.success". Empty = accept all.
    event_filter    TEXT[],
    -- What to do on a successful receive.
    actions_json    JSONB NOT NULL DEFAULT '[]',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS deploy_hook_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    hook_id         UUID NOT NULL REFERENCES deploy_hooks(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    source          TEXT NOT NULL,
    -- Raw event type as reported by the source (e.g. "deployment.success").
    event_type      TEXT,
    payload_json    JSONB NOT NULL,
    signature_valid BOOLEAN NOT NULL,
    processed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Result of each configured action; array of {action, success, error?}
    action_results  JSONB NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS deploy_hook_events_hook_idx
    ON deploy_hook_events (hook_id, processed_at DESC);
CREATE INDEX IF NOT EXISTS deploy_hook_events_tenant_idx
    ON deploy_hook_events (tenant_id, processed_at DESC);
