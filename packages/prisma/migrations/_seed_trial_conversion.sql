-- Trial-to-paid conversion tracking.
--
-- Sales + finance need to model the full funnel: signup → trial start →
-- trial activity → upgrade or expire. The billing module already owns
-- subscriptions; this module captures the trial-specific journey + the
-- conversion events the growth team optimizes against.
--
-- Tables:
--   trial_episodes   — one row per trial period (a tenant may have
--                      multiple if they re-trialed after expiry).
--   trial_activities — per-episode counters that drive the "is this
--                      trial healthy?" view (messages sent, agents
--                      configured, webhooks wired, etc).
--   trial_offers     — promo offers extended to a tenant (extra days,
--                      discount, custom-credit) with acceptance state.

CREATE TABLE IF NOT EXISTS trial_episodes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    plan_tier       TEXT NOT NULL,              -- 'STARTER','GROWTH','BUSINESS'
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ NOT NULL,
    -- 'ACTIVE' | 'CONVERTED' (upgraded to paid) | 'EXPIRED' (timed out
    -- without upgrade) | 'CANCELLED' (tenant explicitly ended early).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','CONVERTED','EXPIRED','CANCELLED')),
    -- Snapshot of who started this trial (often a separate field from
    -- the tenant creator — Sales reps grant trials too).
    started_by      UUID,
    -- Set on CONVERTED. The subscription that took over from this trial.
    conversion_subscription_id UUID,
    conversion_revenue_cents BIGINT,
    converted_at    TIMESTAMPTZ,
    ended_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS trial_episodes_tenant_idx
    ON trial_episodes (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS trial_episodes_state_idx
    ON trial_episodes (state, expires_at) WHERE state = 'ACTIVE';

CREATE TABLE IF NOT EXISTS trial_activities (
    episode_id      UUID PRIMARY KEY REFERENCES trial_episodes(id) ON DELETE CASCADE,
    messages_sent   INTEGER NOT NULL DEFAULT 0,
    api_calls       INTEGER NOT NULL DEFAULT 0,
    agents_configured INTEGER NOT NULL DEFAULT 0,
    webhooks_wired  INTEGER NOT NULL DEFAULT 0,
    team_invited    BOOLEAN NOT NULL DEFAULT FALSE,
    payment_method_added BOOLEAN NOT NULL DEFAULT FALSE,
    -- 0..100 health computed from the counters above. Drives the
    -- "this trial is likely to convert" leaderboard the sales team
    -- consults daily.
    health_score    SMALLINT NOT NULL DEFAULT 0,
    last_activity_at TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trial_offers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    episode_id      UUID NOT NULL REFERENCES trial_episodes(id) ON DELETE CASCADE,
    -- 'EXTEND' (more trial days), 'DISCOUNT' (% off first invoice),
    -- 'CREDIT' (USD credit), 'WAIVE_FEE' (skip a one-time fee).
    kind            TEXT NOT NULL CHECK (kind IN ('EXTEND','DISCOUNT','CREDIT','WAIVE_FEE')),
    -- For EXTEND: days. For DISCOUNT: percentage 1..100. For CREDIT:
    -- cents. For WAIVE_FEE: encoded fee identifier.
    value           INTEGER NOT NULL,
    reason          TEXT,
    state           TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (state IN ('PENDING','ACCEPTED','DECLINED','EXPIRED')),
    expires_at      TIMESTAMPTZ,
    offered_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at      TIMESTAMPTZ,
    offered_by      UUID
);

CREATE INDEX IF NOT EXISTS trial_offers_episode_idx
    ON trial_offers (episode_id, offered_at DESC);
