-- CSAT / NPS surveys.
--
-- A survey rule fires after a conversation event matches a trigger
-- (e.g., "conversation closed by agent"). The dispatcher sends the
-- survey via the recipient's preferred channel; the recipient's
-- response lands at /v1/surveys/respond and persists here.
--
-- Two tables:
--   • survey_definitions — the rule + the question text + the scale.
--   • survey_responses   — one row per recipient response, joined back
--                          to the conversation that triggered it.

CREATE TABLE IF NOT EXISTS survey_definitions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('CSAT', 'NPS', 'CES', 'CUSTOM')),
    -- Triggering: when does the survey fire?
    trigger_event   TEXT NOT NULL DEFAULT 'conversation.resolved'
                    CHECK (trigger_event IN ('conversation.resolved','message.delivered','agent.run.completed','manual')),
    -- Per-recipient throttle so we don't survey the same person every chat.
    cooldown_days   INT NOT NULL DEFAULT 30,
    -- Channel preference: pick the contact's most-used channel, or pin one.
    pinned_channel  TEXT,
    -- Question + scale.
    question        TEXT NOT NULL,
    scale_low       INT NOT NULL DEFAULT 1,
    scale_high      INT NOT NULL DEFAULT 5,
    scale_low_label TEXT NOT NULL DEFAULT 'Very poor',
    scale_high_label TEXT NOT NULL DEFAULT 'Excellent',
    follow_up       TEXT,                   -- "Tell us more" prompt for low scores
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS survey_definitions_project_event_idx
    ON survey_definitions (project_id, trigger_event, enabled);

CREATE TABLE IF NOT EXISTS survey_responses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    survey_id       UUID NOT NULL REFERENCES survey_definitions(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID,
    contact_id      UUID,
    -- The numeric answer (CSAT 1-5, NPS 0-10, CES 1-7).
    score           INT NOT NULL,
    -- Optional free-text follow-up.
    comment         TEXT,
    -- Sent_at lets us compute response time for the dashboard.
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at    TIMESTAMPTZ,
    -- Token used in the recipient's link (one-shot).
    response_token  TEXT NOT NULL UNIQUE,
    -- Channel the survey actually went out on.
    channel         TEXT NOT NULL,
    metadata_json   JSONB
);

CREATE INDEX IF NOT EXISTS survey_responses_survey_idx
    ON survey_responses (survey_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS survey_responses_conversation_idx
    ON survey_responses (conversation_id);
CREATE INDEX IF NOT EXISTS survey_responses_contact_recent_idx
    ON survey_responses (project_id, contact_id, sent_at DESC);
