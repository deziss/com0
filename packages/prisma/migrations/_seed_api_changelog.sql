-- API changelog + breaking-change tracker.
--
-- Enterprise buyers want assurance about API stability. We publish a
-- machine-readable changelog that covers:
--
--   • New endpoints / fields (ADDITIVE — safe for existing clients)
--   • Changed semantics (BEHAVIORAL — caution warranted)
--   • Removed / renamed endpoints or fields (BREAKING — clients must update)
--   • Deprecations (DEPRECATION — removed in a future version)
--
-- The changelog is the source of truth for the public docs site and for
-- the "breaking changes" email digest we send to webhook-subscribed
-- tenants before a breaking change goes live.
--
-- Two tables: api_versions (one row per API version) + api_changelog_entries
-- (individual changes). The "current version" is the highest api_versions
-- row with status='GA'.

CREATE TABLE IF NOT EXISTS api_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version         TEXT NOT NULL UNIQUE,   -- e.g. '2024-05-01'
    -- 'BETA' | 'GA' | 'DEPRECATED' | 'SUNSET'
    status          TEXT NOT NULL DEFAULT 'BETA'
        CHECK (status IN ('BETA','GA','DEPRECATED','SUNSET')),
    -- When the version was promoted to GA.
    ga_at           TIMESTAMPTZ,
    -- When DEPRECATED status was set; sunset_at is when we stop accepting it.
    deprecated_at   TIMESTAMPTZ,
    sunset_at       TIMESTAMPTZ,
    release_notes   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_changelog_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version         TEXT NOT NULL REFERENCES api_versions(version) ON DELETE CASCADE,
    -- 'ADDITIVE' | 'BEHAVIORAL' | 'BREAKING' | 'DEPRECATION' | 'SECURITY'
    change_type     TEXT NOT NULL CHECK (change_type IN
        ('ADDITIVE','BEHAVIORAL','BREAKING','DEPRECATION','SECURITY')),
    -- HTTP method + path pattern affected. Null for global changes.
    method          TEXT,
    path            TEXT,
    -- Human-readable title + description (rendered in the docs changelog).
    title           TEXT NOT NULL,
    description     TEXT,
    -- Migration instructions for affected clients.
    migration_guide TEXT,
    -- For BREAKING / DEPRECATION: which version removes the old behaviour.
    removed_in      TEXT,
    -- Whether this entry has been sent in the customer notification digest.
    notified_at     TIMESTAMPTZ,
    -- Tags for filtering in the docs site ('billing','messaging','ai', etc.)
    tags            TEXT[] NOT NULL DEFAULT '{}',
    published       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS api_changelog_version_idx
    ON api_changelog_entries (version, published, created_at DESC);
CREATE INDEX IF NOT EXISTS api_changelog_breaking_idx
    ON api_changelog_entries (change_type, published, notified_at NULLS FIRST)
    WHERE change_type IN ('BREAKING','DEPRECATION');
