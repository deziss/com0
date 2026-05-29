-- Step-up auth challenges for sensitive operations.
--
-- A logged-in session is fine for the 90% of operations. For the 10%
-- that are financially or security-sensitive — rotating API keys,
-- changing billing payment method, exporting PII via DSR, revoking an
-- OAuth grant, modifying SSO config — we want a *fresh* proof of
-- identity. Step-up issues a short-lived challenge bound to (user,
-- action, resource); the user clears it via WebAuthn, TOTP, or
-- email-magic-link, and the operation goes through with a stamped
-- step-up token attached.
--
-- The challenge has a small TTL (5 min by default) so a credential
-- shared by an attacker after the user already proved up doesn't
-- carry forward across actions — every sensitive action requires its
-- own challenge.
--
-- Distinct from the existing `step-up-flows` module (a future home
-- for full passwordless setup); this is the per-action challenge log.

CREATE TABLE IF NOT EXISTS step_up_challenges (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id         UUID NOT NULL,
    -- The action the challenge gates. Allowlisted in service code.
    action          TEXT NOT NULL,
    -- Optional resource scope (the api key id being rotated, the
    -- payment method being changed, etc).
    resource_type   TEXT,
    resource_id     TEXT,
    -- 'WEBAUTHN' | 'TOTP' | 'EMAIL_LINK' | 'SMS_OTP'. We accept any of
    -- the user's enrolled factors.
    accepted_factors TEXT[] NOT NULL,
    -- 'PENDING' | 'PASSED' | 'FAILED' | 'EXPIRED'.
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','PASSED','FAILED','EXPIRED')),
    -- Factor actually used to clear the challenge.
    cleared_with    TEXT,
    -- Short-lived (~5 min). After expiry the row stays for audit but
    -- no longer counts as proof.
    expires_at      TIMESTAMPTZ NOT NULL,
    -- The token returned to the client when PASSED — bind to the
    -- specific (user, action, resource) tuple. Service verifies the
    -- tuple on every sensitive call.
    token_hash      TEXT,
    -- IP/UA captured for audit.
    ip_address      INET,
    user_agent      TEXT,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS step_up_challenges_user_idx
    ON step_up_challenges (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS step_up_challenges_state_idx
    ON step_up_challenges (state, expires_at);
