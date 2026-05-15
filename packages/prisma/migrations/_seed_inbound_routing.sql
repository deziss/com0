-- Inbound message routing rules.
--
-- When an SMS, WhatsApp message, or voice call arrives, the inbound-receiver
-- service needs to decide what to do with it:
--   • Route to a webhook endpoint (default Twilio-compatible behaviour).
--   • Assign to a conversation thread + human agent inbox.
--   • Trigger an IVR flow (voice) or auto-reply template (SMS/WA).
--   • Hand off to an AI agent.
--   • Block/ignore (e.g. STOP already processed, spam filter).
--
-- Rules are evaluated in priority order. The first matching rule wins.
-- A rule can match on: keyword, regex, sender country, time-of-day window,
-- sender number prefix, channel, or "catch-all" (no conditions = default).
--
-- Rules live per-project and per-channel; the inbound-receiver fetches the
-- compiled rule set from a Redis cache (TTL 30s) refreshed on every rule edit.

CREATE TABLE IF NOT EXISTS inbound_routing_rules (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- 'sms' | 'whatsapp' | 'voice' | 'email' | 'rcs'
    channel         TEXT NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Lower number = higher priority (evaluated ascending).
    priority        INTEGER NOT NULL DEFAULT 100,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Match conditions (all must be true unless match_mode='ANY').
    match_mode      TEXT NOT NULL DEFAULT 'ALL'
        CHECK (match_mode IN ('ALL','ANY')),
    -- Keyword exact match (case-insensitive).
    keyword         TEXT,
    -- Regex match against the message body.
    body_regex      TEXT,
    -- ISO-3166-1 alpha-2 country codes that qualify.
    sender_countries TEXT[],
    -- E.164 prefix (e.g. '+1') to match sender.
    sender_prefix   TEXT,
    -- Time-of-day window in project timezone. 'HH:MM-HH:MM'.
    time_window     TEXT,
    -- Days of week bitmask (1=Mon..7=Sun).
    days_of_week    SMALLINT,
    -- Action to take when matched.
    -- 'WEBHOOK' | 'AGENT_INBOX' | 'IVR_FLOW' | 'AUTO_REPLY' | 'AI_AGENT' | 'BLOCK'
    action          TEXT NOT NULL
        CHECK (action IN
            ('WEBHOOK','AGENT_INBOX','IVR_FLOW','AUTO_REPLY','AI_AGENT','BLOCK')),
    -- Action-specific parameters.
    webhook_id      UUID,
    ivr_flow_id     UUID,
    auto_reply_template_id UUID,
    ai_agent_id     UUID,
    -- Fallback: if the action fails (webhook 5xx, agent overloaded), fall through
    -- to the next matching rule instead of dropping the message.
    fallthrough_on_error BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_routing_rules_project_channel_idx
    ON inbound_routing_rules (project_id, channel, priority ASC)
    WHERE enabled = TRUE;

-- Test harness: record what rule would fire for a given inbound payload.
-- Written by the "dry-run test" endpoint so operators can validate rules
-- before go-live without processing real traffic.
CREATE TABLE IF NOT EXISTS inbound_routing_test_results (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id      UUID NOT NULL,
    -- The payload that was tested.
    test_payload    JSONB NOT NULL,
    -- Which rule matched (null = no match → fell off end of list).
    matched_rule_id UUID REFERENCES inbound_routing_rules(id) ON DELETE SET NULL,
    matched_action  TEXT,
    evaluation_log  JSONB NOT NULL DEFAULT '[]',
    tested_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_routing_test_results_project_idx
    ON inbound_routing_test_results (project_id, tested_at DESC);
