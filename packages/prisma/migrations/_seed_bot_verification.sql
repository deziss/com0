-- Bot detection / human verification challenges.
--
-- Distinct from step-up-auth (which proves *identity*); this proves
-- *humanity*. Use cases:
--   • Inbound web form submissions: refuse if the bot score is high.
--   • Embedded chat widget: ramp friction when traffic looks scripted.
--   • Public optin forms: stop scraper abuse.
--   • Webhook ingress with anonymous senders.
--
-- Three challenge kinds, in order of friction:
--   HEURISTIC  — server-side risk score from IP / UA / timing / referrer.
--                No client interaction; we return a verdict instantly.
--   INVISIBLE  — front-end emits a token (Turnstile / hCaptcha / reCAPTCHA
--                v3). We verify with the provider before clearing.
--   INTERACTIVE — full visible challenge (checkbox / puzzle). Friction-y,
--                only used when the score is high or invisible failed.

CREATE TABLE IF NOT EXISTS bot_challenges (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('HEURISTIC','INVISIBLE','INTERACTIVE')),
    -- Provider for INVISIBLE / INTERACTIVE: 'TURNSTILE','HCAPTCHA',
    -- 'RECAPTCHA_V3','RECAPTCHA_V2','PROOF_OF_WORK'.
    provider        TEXT,
    -- 'PENDING' (issued, awaiting client) | 'PASSED' | 'FAILED' |
    -- 'EXPIRED' (timed out).
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','PASSED','FAILED','EXPIRED')),
    -- 0..100 — higher = more bot-likely. Computed at issue time for
    -- HEURISTIC; for INVISIBLE/INTERACTIVE we stamp it post-verify if
    -- the provider returns one.
    bot_score       SMALLINT,
    -- Token returned on PASS — client attaches to the gated request.
    -- Stored as SHA-256 hash so we don't keep the cleartext.
    token_hash      TEXT,
    expires_at      TIMESTAMPTZ NOT NULL,
    -- Captured fingerprint signals — none are PII on their own.
    ip_address      INET,
    user_agent      TEXT,
    referrer        TEXT,
    accept_language TEXT,
    -- Free-form features that fed the score (timing buckets, mouse-move
    -- proxy, header order anomalies). Useful for audits.
    signals         JSONB,
    failure_reason  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS bot_challenges_state_idx
    ON bot_challenges (state, expires_at);
CREATE INDEX IF NOT EXISTS bot_challenges_tenant_idx
    ON bot_challenges (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bot_challenges_ip_idx
    ON bot_challenges (ip_address, created_at DESC) WHERE ip_address IS NOT NULL;

-- Per-tenant config: which provider/keys, escalation thresholds.
CREATE TABLE IF NOT EXISTS bot_verification_config (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    -- Which provider to default to for INVISIBLE / INTERACTIVE.
    provider        TEXT NOT NULL DEFAULT 'TURNSTILE',
    -- Hashed site-secret reference (resolved via the secrets module by id).
    secret_ref_id   UUID,
    -- Threshold for auto-escalating HEURISTIC → INVISIBLE → INTERACTIVE.
    escalate_invisible_at_score   SMALLINT NOT NULL DEFAULT 40,
    escalate_interactive_at_score SMALLINT NOT NULL DEFAULT 70,
    -- Trusted IP ranges that bypass scoring (internal QA, partner egress).
    trusted_cidrs   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
