-- Inbound conversation routing rules.
--
-- A rule is a matcher → action pair. The inbound dispatcher walks the
-- ordered list of enabled rules per project and applies the first match.
-- "Match" is JSONLogic-flavored predicate over the inbound envelope:
--
--   {
--     "channel": "EMAIL",
--     "to": "support@acme.com",
--     "subject": "...",
--     "bodyContains": "refund",
--     "businessHours": true,
--     "contactSegment": "VIP"
--   }
--
-- Action shapes (one per rule):
--
--   { "kind": "ASSIGN_TEAM", "teamId": "..." }
--   { "kind": "ASSIGN_AGENT", "agentId": "..." }       // AI agent (auto-respond)
--   { "kind": "ASSIGN_QUEUE", "queueName": "billing" }
--   { "kind": "TAG", "tags": ["urgent", "refund"] }
--   { "kind": "AUTO_RESPOND", "templateId": "..." }
--   { "kind": "DROP" }                                  // spam, off-topic
--
-- We keep the rule itself in JSONB on a single row instead of normalizing
-- across many tables — every other choice slows down the inbound hot
-- path with extra joins, and the rule shape is dynamic enough that a
-- relational schema would calcify behavior we want to evolve.

CREATE TABLE IF NOT EXISTS inbound_routing_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    priority        INT NOT NULL DEFAULT 100,             -- lower runs first
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    match_json      JSONB NOT NULL,                       -- predicate
    action_json     JSONB NOT NULL,                       -- action
    -- Health: increment on every match + decision; useful for the
    -- dashboard's "this rule fired 12,847 times in the last 7 days" UI.
    match_count     BIGINT NOT NULL DEFAULT 0,
    last_matched_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inbound_routing_rules_project_priority_idx
    ON inbound_routing_rules (project_id, priority, enabled);
