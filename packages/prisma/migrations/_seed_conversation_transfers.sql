-- Conversation transfers between agents / queues / teams.
--
-- Inbound conversations get assigned to either a human agent or an AI
-- agent. Transferring mid-conversation is constant — "this is a billing
-- question, transfer to the billing queue", "I need to step out, hand
-- off to Alice", "the customer asked for a human, hand off from AI to
-- next available". We track the full transfer chain so support leads
-- can see "this thread bounced 4 times before it resolved" and tune
-- their routing.
--
-- Each transfer captures source + destination + reason + acceptance
-- state, plus an optional warm-handoff note from the transferring
-- agent to the receiver.

CREATE TABLE IF NOT EXISTS conversation_transfers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    -- Source — exactly one of agent / ai / queue is set.
    source_kind     TEXT NOT NULL CHECK (source_kind IN ('AGENT','AI','QUEUE','SYSTEM')),
    source_id       UUID,
    -- Destination.
    target_kind     TEXT NOT NULL CHECK (target_kind IN ('AGENT','AI','QUEUE')),
    target_id       UUID,
    -- 'BILLING','TECH_SUPPORT','HUMAN_REQUEST','LOW_CONFIDENCE',
    -- 'OUT_OF_HOURS','BREAK','OUTSIDE_SKILLSET','CUSTOM'.
    reason          TEXT NOT NULL,
    -- Free-form note from the transferring agent to the receiver — the
    -- "warm handoff". Capped at 2000 chars in service code.
    handoff_note    TEXT,
    -- 'PENDING' (queued for accept) | 'ACCEPTED' | 'REJECTED' (target
    -- bounced back) | 'EXPIRED' (timed out waiting for an agent to grab).
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACCEPTED','REJECTED','EXPIRED')),
    -- Latency from issued → accepted. Powers the "transfers SLA" view.
    accepted_in_ms  INTEGER,
    rejection_reason TEXT,
    -- Who actioned the accept/reject (so a rejection is auditable to a
    -- specific agent and the chain attribution stays clean).
    actioned_by     UUID,
    initiated_by    UUID,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS conversation_transfers_conv_idx
    ON conversation_transfers (conversation_id, issued_at);
CREATE INDEX IF NOT EXISTS conversation_transfers_pending_idx
    ON conversation_transfers (target_kind, target_id, issued_at)
    WHERE state = 'PENDING';
CREATE INDEX IF NOT EXISTS conversation_transfers_tenant_idx
    ON conversation_transfers (tenant_id, issued_at DESC);
