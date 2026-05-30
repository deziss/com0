-- Multi-language template variants.
--
-- Templates already exist as canonical English bodies. Real-world
-- senders need to deliver the *same template* in 8+ languages depending
-- on the recipient's locale. We treat each language as a variant of
-- the parent template — same merge fields, same DOM, different body —
-- so the dispatcher just needs to pick the right variant at send time.
--
-- Resolution order at send time:
--   1. Exact recipient locale ("fr-CA")
--   2. Language only ("fr")
--   3. Tenant default fallback locale (configurable, defaults to "en")
--   4. The template's English body (failsafe)
--
-- Translations may be machine-generated; we mark whether the body has
-- been reviewed by a human so the dashboard can surface "n unreviewed
-- translations".

CREATE TABLE IF NOT EXISTS template_translations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    locale          TEXT NOT NULL,                  -- 'en','en-US','fr','fr-CA','ja',...
    subject         TEXT,
    body            TEXT NOT NULL,
    -- 'HUMAN' (authored or reviewed by a person), 'MACHINE' (untouched
    -- LLM/MT output), 'IMPORTED' (came from a Crowdin / Lokalise feed).
    source          TEXT NOT NULL DEFAULT 'HUMAN'
        CHECK (source IN ('HUMAN','MACHINE','IMPORTED')),
    reviewed        BOOLEAN NOT NULL DEFAULT FALSE,
    reviewed_by     UUID,
    reviewed_at     TIMESTAMPTZ,
    -- Stable hash of (subject, body) used to short-circuit re-translation
    -- when the canonical template hasn't drifted since last MT run.
    fingerprint     TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (template_id, locale)
);

CREATE INDEX IF NOT EXISTS template_translations_tenant_idx
    ON template_translations (tenant_id, template_id);
CREATE INDEX IF NOT EXISTS template_translations_unreviewed_idx
    ON template_translations (tenant_id, reviewed) WHERE reviewed = FALSE;

-- Per-tenant fallback locale config. One row per tenant; if absent we
-- fall back to 'en' in service code.
CREATE TABLE IF NOT EXISTS tenant_locale_settings (
    tenant_id       UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    fallback_locale TEXT NOT NULL DEFAULT 'en',
    supported_locales TEXT[] NOT NULL DEFAULT ARRAY['en']::TEXT[],
    machine_translate_provider TEXT,         -- 'GOOGLE','DEEPL','OPENAI','none'
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
