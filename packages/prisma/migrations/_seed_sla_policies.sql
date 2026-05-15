-- Conversation SLA policies + breach events.
--
-- Each project picks zero-or-more SLA policies. A policy says "for
-- conversations matching this filter, first-response must happen
-- within X minutes and resolution within Y minutes". The conversation
-- service computes against the policy on every state change; breaches
-- raise a row in `conversation_sla_breaches` for the operator inbox.
--
-- We deliberately let policies overlap. The narrowest matching policy
-- wins on conflict (more specific = lower `policy.priority` value).

CREATE TABLE IF NOT EXISTS sla_policies (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Selectors: which conversations this applies to.
    channels        TEXT[] NOT NULL DEFAULT '{}',         -- empty = all
    priority_levels TEXT[] NOT NULL DEFAULT '{}',         -- LOW/MEDIUM/HIGH/CRITICAL — empty = all
    contact_segments UUID[] NOT NULL DEFAULT '{}',
    -- Timer thresholds.
    first_response_minutes INT,                            -- null = no FR target
    resolution_minutes     INT,                            -- null = no resolution target
    -- Business-hours gate. If true, the timer pauses outside the
    -- project's business hours. Useful for B2B support that doesn't
    -- run a 24/7 desk.
    business_hours_only BOOLEAN NOT NULL DEFAULT FALSE,
    -- Lower = more specific = wins ties.
    priority        INT NOT NULL DEFAULT 100,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sla_policies_project_idx
    ON sla_policies (project_id, enabled, priority);

CREATE TABLE IF NOT EXISTS conversation_sla_breaches (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    policy_id       UUID NOT NULL REFERENCES sla_policies(id) ON DELETE CASCADE,
    breach_kind     TEXT NOT NULL CHECK (breach_kind IN ('FIRST_RESPONSE','RESOLUTION')),
    target_minutes  INT NOT NULL,
    actual_minutes  INT,                                  -- null until the relevant event lands
    breached_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,                          -- when the underlying timer eventually completed
    notified        BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE INDEX IF NOT EXISTS sla_breaches_project_open_idx
    ON conversation_sla_breaches (project_id, breached_at DESC)
    WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS sla_breaches_conversation_idx
    ON conversation_sla_breaches (conversation_id);
