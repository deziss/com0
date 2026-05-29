-- Out-of-office auto-responder.
--
-- Distinct from the AI agent (which answers anything) and quiet-hours
-- (which suppresses outbound sends). This is the "we're closed until
-- Monday, here's what to do in the meantime" canned reply that fires
-- *once per conversation* when a customer messages outside business
-- hours or during an explicit closure period.
--
-- One config per (tenant, project, channel). When inbound arrives we
-- evaluate (a) is the project's holiday calendar saying "closed today"
-- → fire holiday template; (b) is it outside `business_hours_json` →
-- fire OOO template; (c) otherwise no auto-reply, route normally.
--
-- We dedupe by conversation_id so a customer sending five rapid-fire
-- messages doesn't get five OOO responses — they get one, the rest
-- queue for a human.

CREATE TABLE IF NOT EXISTS out_of_office_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    channel         TEXT NOT NULL,                     -- 'SMS','EMAIL','WHATSAPP','VOICE','*'
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Business hours per weekday in tenant's TZ. JSONB so we can express
    -- multi-window days, e.g. lunch closures.
    --   { "mon": [{start: "09:00", end: "12:00"}, {start: "13:00", end: "18:00"}],
    --     "tue": [...], ..., "sun": [] }
    business_hours_json JSONB NOT NULL DEFAULT '{}',
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    -- Reference to a template (rendered + sent on trigger). Plain-text
    -- fallback if the template is missing or fails to render.
    template_id     UUID,
    plain_body      TEXT NOT NULL DEFAULT
        'Thanks for your message — we''re currently out of office and will reply on the next business day.',
    holiday_template_id UUID,
    holiday_plain_body  TEXT NOT NULL DEFAULT
        'Thanks for reaching out — we''re closed today for a holiday. We''ll respond on our next business day.',
    -- Don't fire more than once per conversation per `dedupe_window_minutes`.
    dedupe_window_minutes INTEGER NOT NULL DEFAULT 1440,    -- 24h
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, project_id, channel)
);

CREATE TABLE IF NOT EXISTS out_of_office_sends (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    config_id       UUID NOT NULL REFERENCES out_of_office_configs(id) ON DELETE CASCADE,
    conversation_id UUID NOT NULL,
    reason          TEXT NOT NULL CHECK (reason IN ('OUTSIDE_HOURS','HOLIDAY')),
    message_id      UUID,
    sent_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS out_of_office_sends_dedupe_idx
    ON out_of_office_sends (config_id, conversation_id, sent_at DESC);
