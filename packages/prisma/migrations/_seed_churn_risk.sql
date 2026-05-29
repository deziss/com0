-- Tenant churn risk scoring.
--
-- Customer success needs an early warning system: which tenants are
-- trending toward churn so we can intervene before they cancel. We
-- compute a 0..100 score per tenant on a daily sweep, persisted here
-- so the CS dashboard has a snapshot to sort/filter against (vs.
-- recomputing from raw events on every page load).
--
-- Signals (weighted in service code):
--   • 30-day send volume delta (down >50% over 14 days = strong signal)
--   • support ticket count + sentiment (more tickets, more negative)
--   • billing-failure events
--   • API error rate trend
--   • feature breadth (single-channel tenants churn more than multi-)
--   • days since last login by any team member
--
-- We keep the history (one row per (tenant, computed_at::date)) so we
-- can plot the trend on each tenant's CS panel.

CREATE TABLE IF NOT EXISTS churn_risk_scores (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- 0 (no risk) .. 100 (imminent). We bucket in service code:
    --   0..30 = healthy, 31..60 = watch, 61..85 = at-risk, 86+ = critical
    score           SMALLINT NOT NULL CHECK (score BETWEEN 0 AND 100),
    bucket          TEXT NOT NULL CHECK (bucket IN ('HEALTHY','WATCH','AT_RISK','CRITICAL')),
    -- Top-3 contributing signals as { signal: weight }. The CS dashboard
    -- surfaces these so the rep knows *why* it's flagged.
    top_signals     JSONB NOT NULL DEFAULT '[]',
    -- Full signal dump for audit + future retraining.
    raw_signals     JSONB NOT NULL DEFAULT '{}',
    computed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, computed_at)
);

CREATE INDEX IF NOT EXISTS churn_risk_recent_idx
    ON churn_risk_scores (tenant_id, computed_at DESC);
CREATE INDEX IF NOT EXISTS churn_risk_bucket_idx
    ON churn_risk_scores (bucket, computed_at DESC)
    WHERE bucket IN ('AT_RISK','CRITICAL');
