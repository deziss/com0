-- WhatsApp Business message templates (HSMs) + approval lifecycle.
--
-- WhatsApp ⩾v2 requires that every template-typed (non-session) outbound
-- message use a Meta-approved template. The template is submitted to
-- Meta's review queue, sits in PENDING for hours-to-days, and lands as
-- APPROVED, REJECTED (with reason), or PAUSED (delivery quality flagged).
-- An approved template is also versioned: a CONTENT_CHANGE causes Meta to
-- re-queue review for the new version while the old one keeps sending.
--
-- This table tracks the live state per (tenant, project, WABA, locale).
-- A poller calls Meta's Graph API every ~5 minutes and updates the local
-- status. The dispatcher rejects sends for non-APPROVED templates with a
-- clear error code so customers fix it instead of getting silent failures.

CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    waba_id         TEXT NOT NULL,   -- WhatsApp Business Account id
    name            TEXT NOT NULL CHECK (name ~ '^[a-z0-9_]{1,512}$'),
    language        TEXT NOT NULL,   -- BCP-47 locale, e.g. 'en_US','pt_BR'
    -- 'AUTHENTICATION' | 'MARKETING' | 'UTILITY'
    category        TEXT NOT NULL CHECK (category IN
        ('AUTHENTICATION','MARKETING','UTILITY')),
    -- Body of the template (header/body/footer/buttons) as canonical JSON.
    components      JSONB NOT NULL,
    -- 'DRAFT' | 'SUBMITTED' | 'PENDING' | 'IN_APPEAL' | 'APPROVED'
    --   | 'REJECTED' | 'DISABLED' | 'PAUSED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SUBMITTED','PENDING','IN_APPEAL','APPROVED',
                          'REJECTED','DISABLED','PAUSED')),
    -- Meta's template id (once accepted into the queue).
    meta_template_id TEXT,
    -- Quality rating Meta reports back: 'GREEN','YELLOW','RED','UNKNOWN'.
    quality_rating  TEXT,
    rejection_reason TEXT,
    -- Reason for PAUSED (Meta gives a string like 'message_quality').
    paused_reason   TEXT,
    last_polled_at  TIMESTAMPTZ,
    submitted_at    TIMESTAMPTZ,
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- One template per (waba, name, language). Reflects Meta's uniqueness.
    UNIQUE (waba_id, name, language)
);
CREATE INDEX IF NOT EXISTS whatsapp_templates_tenant_idx
    ON whatsapp_templates (tenant_id, status);
CREATE INDEX IF NOT EXISTS whatsapp_templates_poll_idx
    ON whatsapp_templates (status, last_polled_at NULLS FIRST)
    WHERE status IN ('SUBMITTED','PENDING','IN_APPEAL','APPROVED');

-- Per-version body history. Meta requires re-approval for content changes;
-- we keep both old (still-sendable) and new (in-review) bodies until the
-- new one is APPROVED, then archive the old.
CREATE TABLE IF NOT EXISTS whatsapp_template_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    template_id     UUID NOT NULL REFERENCES whatsapp_templates(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    components      JSONB NOT NULL,
    -- 'PENDING' | 'APPROVED' | 'REJECTED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','APPROVED','REJECTED','ARCHIVED')),
    meta_template_id TEXT,
    rejection_reason TEXT,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_at     TIMESTAMPTZ,
    archived_at     TIMESTAMPTZ,
    UNIQUE (template_id, version)
);
CREATE INDEX IF NOT EXISTS whatsapp_template_versions_template_idx
    ON whatsapp_template_versions (template_id, version DESC);
