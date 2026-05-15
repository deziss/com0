-- Email template blocks — reusable snippets / partials.
--
-- Tenants quickly grow tired of pasting the same footer/header/CTA across
-- dozens of templates. A "block" is a named, versioned fragment that any
-- template can include via `{{> blockName }}` (Handlebars partial syntax).
-- When the block changes, every template that references it picks up the
-- new content on the next render — no per-template edit needed.
--
-- Versioning: we keep all historical versions because compliance demands
-- "show me exactly the email we sent to user X on date Y" — and that
-- requires reconstructing the block content as it was at send time, not
-- as it is today. The send-side renderer pins the version id used into
-- the message audit row.
--
-- Visibility scope: a block is owned by (tenant, project) but can be
-- marked `shared_across_projects=TRUE` to be reusable across every
-- project under the same tenant.

CREATE TABLE IF NOT EXISTS template_blocks (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    -- Slug used in `{{> name }}`. Must be a valid identifier.
    name            TEXT NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{1,63}$'),
    description     TEXT,
    -- Block category: HTML for email, PLAIN for SMS, MIXED for both.
    kind            TEXT NOT NULL DEFAULT 'HTML'
        CHECK (kind IN ('HTML','PLAIN','MJML','MIXED')),
    -- Current published version id; NULL until first publish.
    published_version_id UUID,
    -- If TRUE, every project under the same tenant can `{{> ... }}` this.
    shared_across_projects BOOLEAN NOT NULL DEFAULT FALSE,
    tags            TEXT[] NOT NULL DEFAULT '{}',
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Per-tenant uniqueness on slug+project (NULL project = tenant-wide block).
    UNIQUE (tenant_id, project_id, name)
);
CREATE INDEX IF NOT EXISTS template_blocks_shared_idx
    ON template_blocks (tenant_id)
    WHERE shared_across_projects = TRUE;

CREATE TABLE IF NOT EXISTS template_block_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    block_id        UUID NOT NULL REFERENCES template_blocks(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    -- 'DRAFT' | 'PUBLISHED' | 'ARCHIVED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
    -- Block body. For HTML: <div>…{{contactName}}…</div>. For MJML:
    -- <mj-section>…</mj-section>. For PLAIN: just text with {{vars}}.
    body            TEXT NOT NULL,
    -- Variables this block expects (used by template editor for autocomplete
    -- and by render-side preflight to warn on undefined vars).
    variables       JSONB NOT NULL DEFAULT '[]',
    -- Optional sample data for preview rendering.
    sample_data     JSONB NOT NULL DEFAULT '{}',
    notes           TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at    TIMESTAMPTZ,
    UNIQUE (block_id, version)
);
CREATE INDEX IF NOT EXISTS template_block_versions_pub_idx
    ON template_block_versions (block_id, status, version DESC);

-- Track which messages used which block version. Lets us answer "show me
-- every email that ever rendered footer-v3" — required for incident
-- response (e.g. broken unsubscribe link in v3).
CREATE TABLE IF NOT EXISTS template_block_usages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    block_version_id UUID NOT NULL REFERENCES template_block_versions(id) ON DELETE CASCADE,
    template_id     UUID,
    message_id      UUID,
    recorded_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS template_block_usages_version_idx
    ON template_block_usages (block_version_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS template_block_usages_template_idx
    ON template_block_usages (template_id, recorded_at DESC);
