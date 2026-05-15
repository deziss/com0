-- Usage threshold alerts.
--
-- Operators configure soft-alert and hard-cutoff thresholds on any
-- metered dimension (messages_sent, sms_segments, email_sends, voice_minutes,
-- api_calls, cost_usd, etc.). When actual usage crosses a threshold we:
--
--   SOFT  — fire all configured notification targets (webhook, email, Slack)
--           and record a triggered_at. No send is blocked.
--   HARD  — block further sends on that dimension + notify. Can be set to
--           auto-reset at the start of the next billing period.
--
-- This is separate from the per-project Budget model (which enforces a
-- total spend ceiling in USD). Usage alerts are more granular: you can
-- alert when you've sent 80% of your monthly SMS quota without having a
-- hard budget in USD.

CREATE TABLE IF NOT EXISTS usage_alerts (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- The metric to watch. Corresponds to usage_records.metric.
    metric          TEXT NOT NULL,
    -- 'SOFT' fires notifications; 'HARD' blocks sends.
    alert_type      TEXT NOT NULL CHECK (alert_type IN ('SOFT','HARD')),
    threshold       NUMERIC NOT NULL,
    -- 'ABSOLUTE' (raw count) or 'PERCENT' (% of plan allowance for this metric).
    threshold_mode  TEXT NOT NULL DEFAULT 'ABSOLUTE'
        CHECK (threshold_mode IN ('ABSOLUTE','PERCENT')),
    -- JSON array of notification targets.
    -- e.g. [{"type":"webhook","url":"..."},{"type":"email","to":"..."},{"type":"slack"}]
    notify_targets  JSONB NOT NULL DEFAULT '[]',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Reset behaviour: 'BILLING_PERIOD' clears triggered_at at period start;
    -- 'MANUAL' stays triggered until operator clears it.
    reset_mode      TEXT NOT NULL DEFAULT 'BILLING_PERIOD'
        CHECK (reset_mode IN ('BILLING_PERIOD','MANUAL')),
    -- Set when the alert fires; cleared on reset.
    triggered_at    TIMESTAMPTZ,
    triggered_value NUMERIC,
    -- Cooldown: don't re-fire within this many minutes after first trigger.
    cooldown_minutes INTEGER NOT NULL DEFAULT 60,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS usage_alerts_tenant_metric_idx
    ON usage_alerts (tenant_id, metric, enabled);
-- Sweep for worker: find alerts that may have just crossed threshold.
CREATE INDEX IF NOT EXISTS usage_alerts_untriggered_idx
    ON usage_alerts (tenant_id, enabled, triggered_at NULLS FIRST);
