-- Conversation reassignment history.
--
-- Every change of who-owns-this-conversation gets a row here. Distinct
-- from `agent_conversation_assignments` (which tracks the active
-- assignment for the round-robin assigner): this is the *audit*
-- timeline a manager opens after a customer escalates "I keep getting
-- bounced between people".
--
-- Reasons are a small enum. The dashboard's hand-off button forces a
-- pick. We deliberately don't accept free-text reasons because the
-- value of this table comes from being able to roll up "Tier-1 → Tier-2
-- escalations spike on Mondays" without an NLP pass over reason text.

CREATE TABLE IF NOT EXISTS conversation_reassignments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    -- Who/what handed it off; who/what picked it up.
    from_kind       TEXT NOT NULL
                    CHECK (from_kind IN ('AGENT','TEAM','QUEUE','AI','UNASSIGNED')),
    from_id         UUID,                                   -- userId / teamId / null for queue
    to_kind         TEXT NOT NULL
                    CHECK (to_kind IN ('AGENT','TEAM','QUEUE','AI','UNASSIGNED')),
    to_id           UUID,
    -- Why. Forced enum so analytics roll up cleanly.
    reason          TEXT NOT NULL CHECK (reason IN (
                      'EOD_HANDOFF',
                      'OUT_OF_OFFICE',
                      'ESCALATION',
                      'SPECIALTY_REQUIRED',
                      'CUSTOMER_REQUEST',
                      'AUTO_ROUND_ROBIN',
                      'AI_LOW_CONFIDENCE',
                      'WORKFLOW',
                      'POLICY'
                    )),
    notes           TEXT,                                   -- optional free-form
    -- The actor that triggered this. NULL for system-driven moves.
    actor_id        UUID,
    actor_kind      TEXT NOT NULL DEFAULT 'OPERATOR'
                    CHECK (actor_kind IN ('OPERATOR','SYSTEM','WORKFLOW','AI')),
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversation_reassignments_conversation_idx
    ON conversation_reassignments (conversation_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS conversation_reassignments_project_recent_idx
    ON conversation_reassignments (project_id, occurred_at DESC);
