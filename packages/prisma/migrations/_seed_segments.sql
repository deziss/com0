-- Contact segments: saved filter sets + static lists for targeting.
-- Dynamic segments recompute membership at send time using the DSL;
-- static segments hold an explicit contact_id set. Materialised counts
-- are refreshed by the segment-refresh worker (once per hour for large
-- tenants; immediate for manual refreshes).

CREATE TABLE segments (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL,
  name            VARCHAR(120)  NOT NULL,
  description     VARCHAR(280),
  kind            VARCHAR(20)   NOT NULL DEFAULT 'DYNAMIC'
                                CHECK (kind IN ('DYNAMIC','STATIC')),
  filter_dsl      JSONB,                     -- compiled DSL (see segments.service.ts)
  nl_query        TEXT,                      -- original natural-language query (if AI-built)
  contact_count   INT           NOT NULL DEFAULT 0,
  last_refreshed_at TIMESTAMPTZ,
  next_refresh_at TIMESTAMPTZ,
  is_refreshing   BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

CREATE INDEX ON segments (tenant_id, project_id) WHERE deleted_at IS NULL;
-- Refresh worker scan
CREATE INDEX ON segments (next_refresh_at)
  WHERE kind = 'DYNAMIC' AND NOT is_refreshing AND deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Static segment membership (only populated when kind = 'STATIC').

CREATE TABLE segment_members (
  segment_id  UUID        NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  contact_id  UUID        NOT NULL,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX ON segment_members (contact_id);

-- ------------------------------------------------------------------ --
-- Computed membership cache for dynamic segments.
-- Written by the refresh worker; queried by the send pipeline.

CREATE TABLE segment_membership_cache (
  segment_id  UUID        NOT NULL,
  contact_id  UUID        NOT NULL,
  cached_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX ON segment_membership_cache (segment_id, cached_at DESC);
-- Batch-lookup: "is contact X in any of these segments?"
CREATE INDEX ON segment_membership_cache (contact_id);

-- ------------------------------------------------------------------ --

CREATE TABLE segment_refresh_log (
  id              UUID        DEFAULT gen_random_uuid(),
  segment_id      UUID        NOT NULL,
  tenant_id       UUID        NOT NULL,
  contact_count   INT,
  duration_ms     INT,
  triggered_by    VARCHAR(40) NOT NULL DEFAULT 'scheduler',
  refreshed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, refreshed_at)
) PARTITION BY RANGE (refreshed_at);

CREATE TABLE segment_refresh_log_default
  PARTITION OF segment_refresh_log DEFAULT;

CREATE INDEX ON segment_refresh_log (segment_id, refreshed_at DESC);
