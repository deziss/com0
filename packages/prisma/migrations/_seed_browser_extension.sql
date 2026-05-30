-- Browser-extension session backend.
--
-- Support agents install a browser extension that surfaces "send this
-- email/SMS as Com0", "search the Com0 KB while I'm in Zendesk", "open
-- this contact's Com0 conversation". The extension needs a per-install
-- session that:
--   1. Doesn't share cookies with the main dashboard (extensions can't
--      reliably read 3rd-party cookies anyway).
--   2. Is revocable independently — if an employee leaves, revoke the
--      extension without touching their other sessions.
--   3. Carries scope restrictions (no full-admin permissions even if
--      the user has them on the dashboard).

CREATE TABLE IF NOT EXISTS browser_extension_installs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    -- 'CHROME','FIREFOX','EDGE','SAFARI' — informational only.
    browser         TEXT NOT NULL,
    extension_version TEXT NOT NULL,
    -- Free-form fingerprint hash for "is this the same install or a
    -- different machine?" detection. Capped at 64 hex chars.
    device_hash     TEXT,
    -- Scopes the extension can use. Defaults to a safe subset; full
    -- admins can grant 'admin:*' explicitly.
    scopes          TEXT[] NOT NULL DEFAULT
        ARRAY['conversations:read','conversations:send','contacts:read','templates:read']::TEXT[],
    -- 'ACTIVE' | 'REVOKED' | 'EXPIRED' (TTL elapsed).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','REVOKED','EXPIRED')),
    -- One-shot enrollment code returned ONCE on /enroll. The extension
    -- exchanges it for a session token via /pair.
    enrollment_code_hash TEXT,
    enrollment_expires_at TIMESTAMPTZ,
    paired_at       TIMESTAMPTZ,
    -- Session token hash. Rotated every 30 days; the extension auto-
    -- refreshes near expiry. We never store the cleartext.
    session_token_hash TEXT,
    session_expires_at TIMESTAMPTZ,
    last_seen_at    TIMESTAMPTZ,
    last_user_agent TEXT,
    revoked_at      TIMESTAMPTZ,
    revoked_reason  TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS browser_extension_user_idx
    ON browser_extension_installs (user_id, state);
CREATE INDEX IF NOT EXISTS browser_extension_token_idx
    ON browser_extension_installs (session_token_hash) WHERE state = 'ACTIVE';

-- Action log: every action the extension performs lands here for audit
-- (the extension is the user's privileged surface inside 3rd-party apps).
CREATE TABLE IF NOT EXISTS browser_extension_actions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    install_id      UUID NOT NULL REFERENCES browser_extension_installs(id) ON DELETE CASCADE,
    -- 'OPEN_CONTACT','SEND_MESSAGE','SEARCH_KB','PUSH_TEMPLATE',
    -- 'NOTE_ADDED','SESSION_REFRESH'.
    action          TEXT NOT NULL,
    resource_type   TEXT,
    resource_id     UUID,
    -- Host URL where the action was triggered (e.g. zendesk.com).
    -- Helps debug "the extension fired the wrong action on Salesforce".
    host            TEXT,
    metadata        JSONB,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS browser_extension_actions_install_idx
    ON browser_extension_actions (install_id, occurred_at DESC);
