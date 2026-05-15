-- Conversation SLA policies and breach tracking.
--
-- Support teams need contractual response-time guarantees:
--   • First response SLA: reply within N minutes of a new conversation.
--   • Resolution SLA: close within N hours.
--   • Per-priority overrides: VIP contacts or high-severity tickets get
--     tighter windows.
--
-- The SLA engine evaluates conversations continuously (triggered by
-- conversation-state events from Kafka) and writes breach records when
-- a deadline passes. Dashboard charts SLA compliance by period, channel,
-- team, and agent. Escalation rules define what happens on breach:
-- notify a Slack channel, reassign to a senior agent, send an auto-reply.

CREATE TABLE IF NOT EXISTS conversation_sla_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    -- 'HIGH' | 'MEDIUM' | 'LOW' | 'DEFAULT'
    priority        TEXT NOT NULL DEFAULT 'DEFAULT'
        CHECK (priority IN ('HIGH','MEDIUM','LOW','DEFAULT')),
    -- Channel this policy applies to (NULL = all channels).
    channel         TEXT,
    -- First response window in minutes (NULL = not tracked).
    first_response_minutes INTEGER,
    -- Next response window (for ongoing threads).
    next_response_minutes  INTEGER,
    -- Resolution window in hours.
    resolution_hours       INTEGER,
    -- Business hours only? If TRUE, clock pauses outside business_hours_json.
    business_hours_only    BOOLEAN NOT NULL DEFAULT FALSE,
    -- {start: "09:00", end: "18:00", days: [1,2,3,4,5], timezone: "Asia/Kolkata"}
    business_hours_json    JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_policies_tenant_idx
    ON conversation_sla_policies (tenant_id, project_id, enabled);

-- Per-conversation SLA deadlines, set when the conversation is created
-- or its priority changes. One active row per conversation per SLA type.
CREATE TABLE IF NOT EXISTS conversation_sla_deadlines (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL,
    tenant_id       UUID NOT NULL,
    policy_id       UUID NOT NULL REFERENCES conversation_sla_policies(id) ON DELETE CASCADE,
    -- 'FIRST_RESPONSE' | 'NEXT_RESPONSE' | 'RESOLUTION'
    sla_type        TEXT NOT NULL
        CHECK (sla_type IN ('FIRST_RESPONSE','NEXT_RESPONSE','RESOLUTION')),
    -- When the deadline fires.
    due_at          TIMESTAMPTZ NOT NULL,
    -- 'PENDING' | 'MET' | 'BREACHED' | 'PAUSED' | 'CANCELLED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','MET','BREACHED','PAUSED','CANCELLED')),
    -- When it was actually resolved (met) or the breach was recorded.
    resolved_at     TIMESTAMPTZ,
    -- Net clock time remaining when paused (for business-hours support).
    paused_remaining_ms BIGINT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_deadlines_due_idx
    ON conversation_sla_deadlines (due_at ASC)
    WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS conversation_sla_deadlines_conv_idx
    ON conversation_sla_deadlines (conversation_id, sla_type, status);

-- Breach events — written when status transitions to BREACHED.
CREATE TABLE IF NOT EXISTS conversation_sla_breaches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deadline_id     UUID NOT NULL REFERENCES conversation_sla_deadlines(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    tenant_id       UUID NOT NULL,
    policy_id       UUID NOT NULL,
    sla_type        TEXT NOT NULL,
    -- How far past the deadline the breach was detected (ms).
    overdue_ms      BIGINT NOT NULL DEFAULT 0,
    -- Assigned agent at time of breach.
    agent_id        UUID,
    breached_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_breaches_tenant_idx
    ON conversation_sla_breaches (tenant_id, breached_at DESC);

-- Escalation rules: what to do when a deadline is about to breach.
CREATE TABLE IF NOT EXISTS conversation_sla_escalations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    policy_id       UUID NOT NULL REFERENCES conversation_sla_policies(id) ON DELETE CASCADE,
    sla_type        TEXT NOT NULL,
    -- Fire when remaining time <= warn_minutes_before.
    warn_minutes_before  INTEGER NOT NULL DEFAULT 10,
    -- Actions: comma-separated list of targets.
    -- 'NOTIFY_ASSIGNEE' | 'NOTIFY_SUPERVISOR' | 'REASSIGN' | 'AUTO_REPLY' | 'WEBHOOK'
    actions         TEXT[] NOT NULL DEFAULT '{}',
    -- For REASSIGN: target team or agent.
    reassign_to_team_id UUID,
    -- For AUTO_REPLY: template to send.
    auto_reply_template_id UUID,
    -- For WEBHOOK: webhook endpoint ID.
    webhook_id      UUID,
    -- BREACH escalations fire after the deadline has passed.
    on_breach       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS conversation_sla_escalations_policy_idx
    ON conversation_sla_escalations (policy_id, sla_type);
