-- Sender IP / domain warmup ramp scheduler.
--
-- The `warmup` module already tracks ESP warmup state; this module adds
-- the *day-by-day ramp schedule* that drives "send up to N messages
-- today from this new IP/domain". Email IPs warm linearly; SMS short-
-- codes ramp by carrier-imposed steps; WhatsApp tiers ramp by 24h
-- conversation counts.
--
-- The send pipeline calls `quotaForToday(senderId)` before dispatch to
-- check whether today's budget is exhausted. The scheduler advances
-- ramp steps daily and surfaces a "ready to graduate" flag once the
-- top of the curve has been comfortably sustained.

CREATE TABLE IF NOT EXISTS warmup_ramps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The sender being warmed. References sender-identities.id.
    sender_id       UUID NOT NULL,
    -- 'EMAIL_IP' | 'EMAIL_DOMAIN' | 'SMS_SHORTCODE' | 'WHATSAPP_TIER'.
    kind            TEXT NOT NULL CHECK (kind IN ('EMAIL_IP','EMAIL_DOMAIN','SMS_SHORTCODE','WHATSAPP_TIER')),
    -- 'SCHEDULED' (not started) | 'ACTIVE' | 'PAUSED' | 'COMPLETED' |
    -- 'FAILED' (blocked by carrier or bounced too hard).
    state           TEXT NOT NULL DEFAULT 'SCHEDULED'
        CHECK (state IN ('SCHEDULED','ACTIVE','PAUSED','COMPLETED','FAILED')),
    -- The full curve as a JSONB array of daily quotas:
    --   [{day: 1, sendBudget: 50}, {day: 2, sendBudget: 100}, ...].
    -- Allowed to be edited mid-ramp (e.g. extend if reputation flat-lines).
    schedule        JSONB NOT NULL,
    current_day     INTEGER NOT NULL DEFAULT 0,
    -- Cumulative counters so we can render "12,500/15,000 today" tiles.
    sent_today      INTEGER NOT NULL DEFAULT 0,
    -- Soft-skip when reputation craters mid-ramp; the worker auto-pauses.
    pause_reason    TEXT,
    -- When the top-of-curve has held for the configured "stable days"
    -- the ramp is considered COMPLETED. Defaults below.
    stable_days_required INTEGER NOT NULL DEFAULT 7,
    stable_days_so_far INTEGER NOT NULL DEFAULT 0,
    -- The day the schedule was last advanced.
    last_advanced_on DATE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (sender_id, kind)
);

CREATE INDEX IF NOT EXISTS warmup_ramps_active_idx
    ON warmup_ramps (state) WHERE state = 'ACTIVE';
CREATE INDEX IF NOT EXISTS warmup_ramps_tenant_idx
    ON warmup_ramps (tenant_id, created_at DESC);

-- Daily counters so the dashboard can render the "actual vs scheduled"
-- chart. One row per (ramp, day).
CREATE TABLE IF NOT EXISTS warmup_ramp_daily (
    ramp_id         UUID NOT NULL REFERENCES warmup_ramps(id) ON DELETE CASCADE,
    day             DATE NOT NULL,
    send_budget     INTEGER NOT NULL,
    sends_attempted INTEGER NOT NULL DEFAULT 0,
    sends_delivered INTEGER NOT NULL DEFAULT 0,
    bounces         INTEGER NOT NULL DEFAULT 0,
    spam_reports    INTEGER NOT NULL DEFAULT 0,
    notes           TEXT,
    PRIMARY KEY (ramp_id, day)
);
