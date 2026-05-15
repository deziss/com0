-- Opt-in capture forms (hosted + embeddable widget).
--
-- A form collects consent for one or more communication channels.
-- Submission stores: contact details, channels consented to, IP address
-- (for GDPR/TCPA evidence), and — when double opt-in is enabled — a
-- confirmation token emailed/SMS'd to the submitter that must be clicked
-- before the contact is activated.
--
-- Forms render as:
--   • A Com0-hosted page: https://forms.c0.link/<tenant>/<slug>
--   • An embeddable <iframe> or web-component on the tenant's own site.
--   • An API call from the tenant's own form (same validation flow).
--
-- Double opt-in flow:
--   1. Submit form → contact created with status PENDING_CONFIRMATION
--      + confirmation_token generated.
--   2. Confirmation email/SMS sent via Com0 messaging pipeline.
--   3. Recipient clicks the link → token validated → contact activated,
--      consent stored in the consent_timeline module.

CREATE TABLE IF NOT EXISTS optin_forms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    slug            TEXT NOT NULL,
    name            TEXT NOT NULL,
    -- 'ACTIVE' | 'DRAFT' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('ACTIVE','DRAFT','ARCHIVED')),
    -- Channels this form collects consent for.
    channels        TEXT[] NOT NULL DEFAULT '{}',
    -- Fields to collect: array of {name, type, required, label}.
    fields_json     JSONB NOT NULL DEFAULT '[]',
    -- Styling overrides (colors, logo URL, custom CSS).
    branding_json   JSONB NOT NULL DEFAULT '{}',
    -- Legal copy shown below the submit button.
    legal_text      TEXT,
    -- Whether a confirmation message is sent before activating the contact.
    double_optin    BOOLEAN NOT NULL DEFAULT FALSE,
    -- Template IDs for the confirmation messages (one per channel).
    confirmation_template_id UUID,
    -- Where to send the submitter after confirming (hosted page only).
    success_redirect_url TEXT,
    -- Custom domain override (tenant CNAME → forms.c0.link).
    custom_domain   TEXT,
    submission_count BIGINT NOT NULL DEFAULT 0,
    confirmation_count BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, slug)
);
CREATE INDEX IF NOT EXISTS optin_forms_tenant_status_idx
    ON optin_forms (tenant_id, project_id, status);

-- One row per form submission.
CREATE TABLE IF NOT EXISTS optin_form_submissions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    form_id         UUID NOT NULL REFERENCES optin_forms(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL,
    -- Contact created or matched by this submission.
    contact_id      UUID,
    -- Field values as collected (encrypted at rest for PII).
    field_values_enc TEXT NOT NULL,
    -- Channels the submitter consented to.
    consented_channels TEXT[] NOT NULL DEFAULT '{}',
    -- 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'EXPIRED' | 'REJECTED'
    status          TEXT NOT NULL DEFAULT 'CONFIRMED'
        CHECK (status IN
            ('PENDING_CONFIRMATION','CONFIRMED','EXPIRED','REJECTED')),
    -- Double opt-in token (hex, 32 bytes). Null for single opt-in.
    confirmation_token TEXT,
    token_expires_at TIMESTAMPTZ,
    confirmed_at    TIMESTAMPTZ,
    -- Origin for GDPR evidence.
    ip_address_enc  TEXT,           -- encrypted; only first 3 octets stored
    referrer_url    TEXT,
    user_agent_hash TEXT,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS optin_form_submissions_form_idx
    ON optin_form_submissions (form_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS optin_form_submissions_token_idx
    ON optin_form_submissions (confirmation_token)
    WHERE confirmation_token IS NOT NULL AND status = 'PENDING_CONFIRMATION';
CREATE INDEX IF NOT EXISTS optin_form_submissions_contact_idx
    ON optin_form_submissions (contact_id)
    WHERE contact_id IS NOT NULL;
