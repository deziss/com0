-- Custom contact tags.
--
-- The Contact row already has free-form `attributesJson` for unbounded
-- key/value pairs. Tags are different — they're a *first-class*
-- categorical label set scoped to the project, with cardinality
-- constraints + an inverted index so "give me every contact tagged
-- VIP" is a single index lookup.
--
-- Two tables: the tag dictionary (the per-project list of allowed
-- tags + their colors / descriptions) and the join table that maps
-- contacts to tags. We use a join table instead of a `tags TEXT[]`
-- column on Contact because:
--
--   1. Tag rename / delete becomes a single UPDATE, not a scan over
--      every Contact row.
--   2. Audit log captures "tag X applied to contact Y" cleanly via
--      INSERT-time triggers without trawling array diffs.
--   3. Bulk-tag operations stream as set-based SQL.

CREATE TABLE IF NOT EXISTS contact_tags (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Slug + display name. The slug is what segments + workflows
    -- reference; the display name is what the operator sees.
    slug            TEXT NOT NULL,
    display_name    TEXT NOT NULL,
    description     TEXT,
    color           TEXT,                                     -- '#hex' or named
    -- "auto" tags are applied by automation (an AI auto-tagger or a
    -- workflow); "manual" tags are operator-applied. We split because
    -- the dashboard's bulk-untag often wants to "untag everything
    -- auto-applied to clear a stale label".
    kind            TEXT NOT NULL DEFAULT 'manual'
                    CHECK (kind IN ('manual','auto')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, slug)
);

CREATE INDEX IF NOT EXISTS contact_tags_project_idx
    ON contact_tags (project_id);

CREATE TABLE IF NOT EXISTS contact_tag_assignments (
    contact_id      UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    tag_id          UUID NOT NULL REFERENCES contact_tags(id) ON DELETE CASCADE,
    -- Source: who/what applied the tag. Useful for the audit view.
    applied_by_kind TEXT NOT NULL DEFAULT 'OPERATOR'
                    CHECK (applied_by_kind IN ('OPERATOR','WORKFLOW','AGENT','IMPORT')),
    applied_by_id   UUID,
    applied_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (contact_id, tag_id)
);

-- Reverse-lookup: "every contact with this tag" is a single scan of
-- the partition; "every tag for this contact" reuses the PK.
CREATE INDEX IF NOT EXISTS contact_tag_assignments_tag_idx
    ON contact_tag_assignments (tag_id);
