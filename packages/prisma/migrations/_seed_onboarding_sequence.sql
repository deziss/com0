-- Tenant onboarding email drip sequence.
--
-- Distinct from `onboarding/onboarding.service.ts` (the in-app *checklist*
-- the tenant sees when they log in) and from `email-onboarding/` (which is
-- the DKIM/SPF setup wizard for sender domains). This is the *outbound*
-- drip we send to the new tenant's admin email after signup, nudging them
-- through their first week.
--
-- Steps are static (defined in code), so no `onboarding_steps` table —
-- only the per-tenant enrollment + send log.

CREATE TABLE IF NOT EXISTS onboarding_enrollments (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    enrolled_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- The admin email we send to. Frozen at enrollment time so changing
    -- the admin's email mid-sequence doesn't redirect retroactively.
    recipient_email TEXT NOT NULL,
    recipient_name  TEXT,
    -- 'ACTIVE' | 'COMPLETED' | 'UNENROLLED'. Completed = drip ran to end;
    -- unenrolled = tenant upgraded / unsubscribed / closed account.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','COMPLETED','UNENROLLED')),
    unenrolled_reason TEXT,
    unenrolled_at   TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS onboarding_enrollments_status_idx
    ON onboarding_enrollments (status);

CREATE TABLE IF NOT EXISTS onboarding_sends (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    step_id         TEXT NOT NULL,
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- ID of the message we enqueued through the messaging pipeline. Lets
    -- us correlate opens/clicks back into deliverability stats.
    message_id      UUID,
    -- Step content can A/B test in future; we record which variant fired.
    variant         TEXT,
    UNIQUE (tenant_id, step_id)         -- never send the same step twice
);

CREATE INDEX IF NOT EXISTS onboarding_sends_tenant_idx
    ON onboarding_sends (tenant_id, sent_at DESC);
