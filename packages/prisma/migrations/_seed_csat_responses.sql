-- CSAT / NPS post-conversation feedback rollup.
--
-- `surveys` exists for general-purpose surveys; this is the narrower,
-- automatically-fired feedback that goes out after a conversation
-- closes. We track one response per (conversation, kind) so a customer
-- can't submit a 1-star + a 5-star for the same chat. Aggregations are
-- precomputed daily/weekly/monthly so the dashboard renders instantly.
--
-- Two scales are first-class:
--   CSAT  — 1..5 thumbs-up scale (5 = very satisfied)
--   NPS   — 0..10, rolled up as %promoters - %detractors
--
-- Optional free-form `comment` field surfaces in a "what people are
-- saying" panel; the inbound-classifier service can post-process it for
-- sentiment, intent, and topic tagging.

CREATE TABLE IF NOT EXISTS csat_responses (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    agent_id        UUID,
    channel         TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('CSAT','NPS')),
    score           SMALLINT NOT NULL,
    comment         TEXT,
    -- 'EMAIL','SMS','IN_APP','VOICE_DTMF'.
    submitted_via   TEXT NOT NULL,
    -- Latency from conversation close → response submitted. Helps spot
    -- when reminders move the needle.
    response_seconds INTEGER,
    submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, kind),
    CHECK (
      (kind = 'CSAT' AND score BETWEEN 1 AND 5) OR
      (kind = 'NPS'  AND score BETWEEN 0 AND 10)
    )
);

CREATE INDEX IF NOT EXISTS csat_responses_tenant_idx
    ON csat_responses (tenant_id, submitted_at DESC);
CREATE INDEX IF NOT EXISTS csat_responses_agent_idx
    ON csat_responses (agent_id, submitted_at DESC) WHERE agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS csat_daily (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    agent_id        UUID,
    day             DATE NOT NULL,
    csat_responses  INTEGER NOT NULL DEFAULT 0,
    csat_score_avg  NUMERIC(4,2),
    nps_responses   INTEGER NOT NULL DEFAULT 0,
    nps_score       NUMERIC(5,2),         -- -100..+100
    PRIMARY KEY (tenant_id, project_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), day)
);
