-- Message templates + versioning.
-- Templates define channel content. Each template has one or more
-- versioned snapshots; active_version_id is set on publish.
-- variants_json holds per-channel content (subject, body, html, mjml, etc.)
-- keyed by channel name. locales_json holds locale overrides keyed by BCP-47 tag.

CREATE TABLE message_templates (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  slug              VARCHAR(80),
  description       TEXT,
  category          VARCHAR(40),
  tags              TEXT[]        NOT NULL DEFAULT '{}',
  active_version_id UUID,
  created_by        UUID,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

CREATE UNIQUE INDEX message_templates_slug_unique
  ON message_templates (project_id, slug)
  WHERE deleted_at IS NULL AND slug IS NOT NULL;

CREATE INDEX ON message_templates (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE template_versions (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id    UUID          NOT NULL REFERENCES message_templates(id) ON DELETE CASCADE,
  version        INT           NOT NULL DEFAULT 1,
  status         VARCHAR(20)   NOT NULL DEFAULT 'DRAFT'
                               CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  variants_json  JSONB         NOT NULL DEFAULT '{}',
  locales_json   JSONB         NOT NULL DEFAULT '{}',
  variables_json JSONB         NOT NULL DEFAULT '[]',
  published_at   TIMESTAMPTZ,
  published_by   UUID,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (template_id, version)
);

CREATE INDEX ON template_versions (template_id, status);
CREATE INDEX ON template_versions (template_id, version DESC);

ALTER TABLE message_templates
  ADD CONSTRAINT fk_active_version
    FOREIGN KEY (active_version_id)
    REFERENCES template_versions(id)
    DEFERRABLE INITIALLY DEFERRED;
