-- Workflow catalog: definitions and immutable version history.
-- The Temporal-backed runtime consumes published versions; the
-- control plane owns authoring, versioning, publishing, and the
-- manual-trigger API. workflow_runs + workflow_run_steps live in
-- _seed_workflow_runs.sql (already created, depends on this file).

CREATE TABLE workflows (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  slug              VARCHAR(80)   NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  description       VARCHAR(280),
  status            VARCHAR(12)   NOT NULL DEFAULT 'DRAFT'
                                  CHECK (status IN ('DRAFT','PUBLISHED','ARCHIVED')),
  -- Points at the currently live version; NULL when draft or archived
  active_version_id UUID,
  dsl_json          JSONB         NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ,
  UNIQUE (project_id, slug)
);

CREATE INDEX ON workflows (project_id, status)  WHERE deleted_at IS NULL;
CREATE INDEX ON workflows (tenant_id)           WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Immutable version snapshots.
-- Every save creates a new row; published versions are never mutated.

CREATE TABLE workflow_versions (
  id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id   UUID        NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version       INT         NOT NULL,
  -- React Flow graph serialised by the dashboard editor
  dsl           JSONB       NOT NULL,
  -- Trigger configuration array (cron, event, webhook, manual, ...)
  triggers      JSONB,
  -- Set when this version is promoted to active
  published_by  UUID,
  published_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);

CREATE INDEX ON workflow_versions (workflow_id, version DESC);

-- Add FK from workflows back to workflow_versions after both tables exist
ALTER TABLE workflows
  ADD CONSTRAINT workflows_active_version_fk
  FOREIGN KEY (active_version_id) REFERENCES workflow_versions(id)
  DEFERRABLE INITIALLY DEFERRED;
