-- Internal operator notes on conversations.
--
-- Notes are visible to anyone with VIEWER+ on the project but never to
-- the customer. Useful for hand-offs ("Asked for refund — check with
-- billing"), context dumps, and at-mentioning teammates.
--
-- We deliberately keep them on a separate table from MessageEvent so
-- "rebuild the timeline" reads remain a single-table scan; notes are
-- joined in by the inbox renderer.

CREATE TABLE IF NOT EXISTS conversation_notes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    author_id       UUID NOT NULL,
    -- Up to 8 KB of markdown — anything longer is asking for a Notion page.
    body            TEXT NOT NULL,
    -- @mention targets, deduped, looked up by team membership at write time.
    mention_user_ids UUID[] NOT NULL DEFAULT '{}',
    -- "Pinned" notes float to the top of the conversation pane.
    pinned          BOOLEAN NOT NULL DEFAULT FALSE,
    edited_at       TIMESTAMPTZ,
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_notes_conversation_idx
    ON conversation_notes (conversation_id, created_at DESC)
    WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS conversation_notes_mentions_idx
    ON conversation_notes USING GIN (mention_user_ids)
    WHERE deleted_at IS NULL;
