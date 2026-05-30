-- Brand safety / content moderation for outbound content.
--
-- DLP catches secret leakage; brand safety catches *reputation-damaging*
-- content — profanity, regulated-product mentions (gambling, alcohol,
-- firearms, crypto), medical claims, election content, or competitor
-- name-drops the brand team forbids. Templates that fail the policy
-- get flagged for review before they can be sent.
--
-- Tables:
--   brand_safety_policies — per-tenant policy: which categories block,
--                           which warn, which allow.
--   brand_safety_rules    — individual lexicon / regex entries inside
--                           a policy. Built-in entries are seeded;
--                           tenants add their own.
--   brand_safety_decisions — every evaluation logged for audit.

CREATE TABLE IF NOT EXISTS brand_safety_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Default action for every category not explicitly mapped.
    default_action  TEXT NOT NULL DEFAULT 'ALLOW'
        CHECK (default_action IN ('ALLOW','WARN','BLOCK')),
    -- Per-category actions (jsonb so we can add categories later without
    -- migrations): { profanity: 'WARN', gambling: 'BLOCK', ... }
    category_actions JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS brand_safety_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- NULL tenant_id = built-in rule, applied to all tenants whose
    -- policy doesn't ALLOW the category.
    scope           TEXT NOT NULL CHECK (scope IN ('BUILTIN','TENANT')),
    -- 'profanity','gambling','alcohol','firearms','crypto','medical',
    -- 'election','competitor','custom'.
    category        TEXT NOT NULL,
    -- 'KEYWORD' (case-insensitive substring), 'REGEX' (full regex).
    matcher         TEXT NOT NULL CHECK (matcher IN ('KEYWORD','REGEX')),
    pattern         TEXT NOT NULL,
    -- 'EN','ES','FR','*'. '*' matches all locales.
    language        TEXT NOT NULL DEFAULT '*',
    -- Optional severity: 1 (mild) … 5 (critical). Influences ordering
    -- on the review screen.
    severity        SMALLINT NOT NULL DEFAULT 3
        CHECK (severity BETWEEN 1 AND 5),
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, category, matcher, pattern)
);

CREATE INDEX IF NOT EXISTS brand_safety_rules_active_idx
    ON brand_safety_rules (category, enabled) WHERE enabled = TRUE;

-- Decisions ledger — every evaluation. Important for SOC2-style
-- "show me what we blocked and why" review.
CREATE TABLE IF NOT EXISTS brand_safety_decisions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    policy_id       UUID REFERENCES brand_safety_policies(id) ON DELETE SET NULL,
    message_id      UUID,
    template_id     UUID,
    -- 'ALLOW' | 'WARN' | 'BLOCK'.
    decision        TEXT NOT NULL CHECK (decision IN ('ALLOW','WARN','BLOCK')),
    matched_rules   JSONB NOT NULL DEFAULT '[]',
    decided_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS brand_safety_decisions_tenant_idx
    ON brand_safety_decisions (tenant_id, decided_at DESC);
