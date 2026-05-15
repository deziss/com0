-- Saved replies / canned responses library.
--
-- Per-project library of pre-written replies an agent can drop into
-- the conversation pane with a slash-command (`/refund`, `/track`).
-- Each saved reply has a shortcut, channels it's valid for, and a
-- usage counter so the dashboard can rank by popularity.
--
-- Variables in the body follow the standard `{{name}}` convention so
-- replies can pull in `{{contact.firstName}}` etc at render time.

CREATE TABLE IF NOT EXISTS saved_replies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- Optional team scope: null means "everyone in the project".
    team_id         UUID,
    title           TEXT NOT NULL,
    shortcut        TEXT NOT NULL,        -- "/refund" — must start with /
    body            TEXT NOT NULL,
    -- Channel allowlist; empty array means "all channels".
    channels        TEXT[] NOT NULL DEFAULT '{}',
    tags            TEXT[] NOT NULL DEFAULT '{}',
    use_count       BIGINT NOT NULL DEFAULT 0,
    last_used_at    TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (project_id, shortcut)
);

CREATE INDEX IF NOT EXISTS saved_replies_project_idx
    ON saved_replies (project_id, use_count DESC);
CREATE INDEX IF NOT EXISTS saved_replies_team_idx
    ON saved_replies (team_id) WHERE team_id IS NOT NULL;
