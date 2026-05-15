-- Email link policies — per-project allow/deny for outbound URLs.
--
-- Two motivating cases:
--
--   • Brand safety. Operators want to refuse sends that contain links
--     to a competitor's domain or a known scam-tracker. Compose-time
--     check + dispatcher fallback both consult this list.
--
--   • Compliance. Some projects (financial, healthcare) are required
--     to keep all outbound links pointing at their own subdomain.
--     `allowAll: false` + an explicit allowlist enforces that.
//
-- Match precedence: rules evaluated newest-rule-first by `priority`,
-- then by created_at. First match wins.

CREATE TABLE IF NOT EXISTS link_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- "DENY" hard-blocks the send; "ALLOW" passes; "WARN" fires a
    -- non-blocking finding the email scorer surfaces inline.
    verdict         TEXT NOT NULL CHECK (verdict IN ('ALLOW','DENY','WARN')),
    -- The pattern is a domain glob: "example.com", "*.example.com",
    -- or a literal path prefix "example.com/promo".
    pattern         TEXT NOT NULL,
    -- Lower priority wins on conflict. Default 100; brand-safety
    -- DENY rules typically sit at 10.
    priority        INT NOT NULL DEFAULT 100,
    -- Project-wide flag to default to deny unless an ALLOW matches.
    -- Implemented by a special "*" pattern that's added/removed
    -- when the operator flips this flag in the UI.
    reason          TEXT,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS link_policies_project_idx
    ON link_policies (project_id, priority, enabled);
