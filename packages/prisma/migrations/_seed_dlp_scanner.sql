-- DLP (Data Loss Prevention) scanner for outbound content.
--
-- Customers want a guard that catches "we accidentally sent a credit
-- card number / SSN / customer's birth certificate" before it leaves
-- the platform. We ship a built-in catalog of common patterns
-- (PAN, SSN, AWS keys, JWT secrets, NHS numbers, etc.) plus per-tenant
-- custom rules.
--
-- The messaging pipeline calls `scan(body)` before dispatch:
--   • ALLOW — no hits, send normally.
--   • REDACT — replace matches with `***` and continue.
--   • BLOCK — refuse to send, surface a DLQ row with the hit kinds
--     so the operator can fix the template.
--
-- Hits are logged (without the matched value) for compliance evidence.

CREATE TABLE IF NOT EXISTS dlp_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    scope           TEXT NOT NULL CHECK (scope IN ('BUILTIN','TENANT')),
    name            TEXT NOT NULL,
    -- Regex applied case-insensitively. We never persist the regex hits
    -- themselves, only counts + a hash of the matched substring (for
    -- "same secret detected twice today" attribution).
    pattern         TEXT NOT NULL,
    -- 'PAN','SSN','AWS_KEY','JWT_SECRET','API_KEY','EMAIL','PHONE',
    -- 'PASSPORT','NHS','SIN','CUSTOM'.
    kind            TEXT NOT NULL,
    -- 'ALLOW' | 'REDACT' | 'BLOCK'. ALLOW = "we noticed but didn't
    -- act" (useful for dashboarding).
    action          TEXT NOT NULL CHECK (action IN ('ALLOW','REDACT','BLOCK')),
    -- Channels the rule applies to. '*' = all.
    channels        TEXT[] NOT NULL DEFAULT ARRAY['*']::TEXT[],
    -- Skip the rule when the recipient is a "trusted" address — e.g.,
    -- internal QA inbox. Free-form list of email/phone fragments.
    trusted_recipients TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, scope, name)
);

CREATE INDEX IF NOT EXISTS dlp_rules_active_idx
    ON dlp_rules (scope, enabled) WHERE enabled = TRUE;

-- Hit ledger — what triggered, when, what we did. Never stores the
-- actual matched text.
CREATE TABLE IF NOT EXISTS dlp_hits (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    message_id      UUID,
    rule_id         UUID REFERENCES dlp_rules(id) ON DELETE SET NULL,
    kind            TEXT NOT NULL,
    action_taken    TEXT NOT NULL CHECK (action_taken IN ('ALLOW','REDACT','BLOCK')),
    channel         TEXT NOT NULL,
    match_count     INTEGER NOT NULL,
    -- SHA-256 of the matched substring (truncated to first 16 chars).
    -- Useful for de-duping repeat-offender secrets without leaking them.
    match_digest    TEXT,
    detected_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS dlp_hits_tenant_idx
    ON dlp_hits (tenant_id, detected_at DESC);
CREATE INDEX IF NOT EXISTS dlp_hits_kind_idx
    ON dlp_hits (kind, detected_at DESC);
