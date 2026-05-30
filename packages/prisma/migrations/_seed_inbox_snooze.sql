-- Inbox snoozing.
--
-- A conversation that's "not actionable until X" should be out of the
-- agent's inbox without being closed. Snoozing pulls the thread off the
-- active queue, schedules a wake event, and (optionally) requeues with
-- a priority bump or auto-assigns to a different queue when it returns.
--
-- Wake reasons: 'TIME' (after N hours), 'CUSTOMER_REPLY' (when they
-- reply), 'EXTERNAL_EVENT' (a webhook fires), 'NEVER' (manual unsnooze).

CREATE TABLE IF NOT EXISTS conversation_snoozes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    snoozed_by      UUID NOT NULL,
    reason          TEXT,
    wake_kind       TEXT NOT NULL CHECK (wake_kind IN ('TIME','CUSTOMER_REPLY','EXTERNAL_EVENT','NEVER')),
    -- For TIME: when to wake. For CUSTOMER_REPLY: NULL (driven by event).
    -- For EXTERNAL_EVENT: NULL (set by external trigger).
    wake_at         TIMESTAMPTZ,
    -- Optional wake-time behavior.
    wake_priority_bump INTEGER NOT NULL DEFAULT 0,        -- adds to queue priority
    wake_assign_to  TEXT,                                  -- 'ORIGINAL','QUEUE','AGENT'
    wake_target_id  UUID,                                  -- agent id or queue id
    -- 'ACTIVE' (currently snoozed) | 'AWOKEN' (woke as planned) |
    -- 'CANCELLED' (manually unsnoozed).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','AWOKEN','CANCELLED')),
    awoken_at       TIMESTAMPTZ,
    awoken_reason   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Single active snooze per conversation. Cancellation flips to
    -- AWOKEN/CANCELLED; new snoozes are then allowed.
    UNIQUE (conversation_id, state) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS conversation_snoozes_active_idx
    ON conversation_snoozes (wake_at) WHERE state = 'ACTIVE' AND wake_kind = 'TIME';
CREATE INDEX IF NOT EXISTS conversation_snoozes_tenant_idx
    ON conversation_snoozes (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS conversation_snoozes_event_idx
    ON conversation_snoozes (conversation_id) WHERE state = 'ACTIVE';
