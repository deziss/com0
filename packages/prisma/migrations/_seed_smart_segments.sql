-- Smart segments — natural-language → segment definition.
--
-- `segments` already stores ordinary contact segments (column filters,
-- list memberships). Smart segments are the AI-translated layer:
-- marketer types "users in Europe who haven't opened an email in 30
-- days but clicked something last quarter", the AI plane emits a
-- compiled segment expression (column predicates + ClickHouse SQL
-- subquery for behavioral filters), we persist both and refresh the
-- materialized membership on a cron.
--
-- Persisting both the prompt and the compiled expression means we can:
--   • Replay the same NL prompt against a smarter model later.
--   • Show the marketer exactly what we're computing.
--   • Let them tweak the compiled expression by hand if the NL miss.

CREATE TABLE IF NOT EXISTS smart_segments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- The original NL prompt.
    nl_prompt       TEXT NOT NULL,
    -- The compiled expression — a JSON object:
    --   { columnPredicates: [...], clickhouseSql: "...", joinedTables: [...] }
    -- Hand-editable; we recompile from NL only when explicitly re-requested.
    compiled        JSONB NOT NULL,
    -- Which model produced the current compilation. Helps with
    -- "was this segment generated when we were on gpt-4-mini? rerun."
    compiler_model  TEXT,
    -- 0..1 confidence the compiler emitted. Sub-0.5 prompts the
    -- dashboard to require human review before activation.
    compiler_confidence DOUBLE PRECISION,
    -- 'DRAFT' | 'ACTIVE' | 'ARCHIVED'. Drafts won't be used by campaigns.
    state           TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (state IN ('DRAFT','ACTIVE','ARCHIVED')),
    -- Cached membership count + freshness.
    member_count    BIGINT,
    last_refreshed_at TIMESTAMPTZ,
    -- Refresh policy — how often the worker recomputes. NULL = manual.
    refresh_cron    TEXT,
    next_refresh_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS smart_segments_project_idx
    ON smart_segments (tenant_id, project_id, state);
CREATE INDEX IF NOT EXISTS smart_segments_refresh_idx
    ON smart_segments (next_refresh_at) WHERE state = 'ACTIVE' AND next_refresh_at IS NOT NULL;

-- Materialized membership snapshots. We keep a single row per
-- (segment, contact); refresh recomputes the set, then swaps the
-- materialized rows atomically.
CREATE TABLE IF NOT EXISTS smart_segment_members (
    segment_id      UUID NOT NULL REFERENCES smart_segments(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Refresh batch id — incremented each refresh. The atomic swap
    -- pattern: insert new rows with the new batch id, delete old rows.
    batch_id        UUID NOT NULL,
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (segment_id, contact_id)
);

CREATE INDEX IF NOT EXISTS smart_segment_members_batch_idx
    ON smart_segment_members (segment_id, batch_id);
