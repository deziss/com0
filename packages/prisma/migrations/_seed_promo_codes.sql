-- Promo / coupon engine.
--
-- Marketing wants to hand out discount codes ("LAUNCH50", "BLACK_FRIDAY",
-- "SALES_REWRITE_$200"). The billing module applies them at invoice
-- time. This service owns the *catalog* and the *redemption* records —
-- which codes exist, what they're worth, who's used them, and whether
-- a given code is still redeemable right now.
--
-- We deliberately keep this generic so it serves multiple flows:
--   • Self-serve trial extensions (give code → trial-conversion extends).
--   • One-time billing discounts.
--   • Account credits (e.g. a customer-success rep awards $200).
--   • Plan upgrades at lock-in price.
--
-- Codes are case-insensitive on lookup but stored as-uploaded for the
-- display string ("BLACK-FRIDAY-2026" vs "black-friday-2026").

CREATE TABLE IF NOT EXISTS promo_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code            TEXT NOT NULL,
    code_normalized TEXT NOT NULL,
    description     TEXT,
    -- 'PERCENT_OFF','AMOUNT_OFF','TRIAL_EXTEND_DAYS','CREDIT','PLAN_LOCK'.
    kind            TEXT NOT NULL CHECK (kind IN
        ('PERCENT_OFF','AMOUNT_OFF','TRIAL_EXTEND_DAYS','CREDIT','PLAN_LOCK')),
    -- PERCENT_OFF: 1..100 (% off).
    -- AMOUNT_OFF: cents off.
    -- TRIAL_EXTEND_DAYS: days.
    -- CREDIT: cents to add to tenant balance.
    -- PLAN_LOCK: months locked (interpreted with metadata.planTier).
    value           INTEGER NOT NULL CHECK (value > 0),
    -- Free-form qualifier — e.g. plan tier the discount is restricted to.
    metadata        JSONB NOT NULL DEFAULT '{}',
    -- Lifecycle window.
    valid_from      TIMESTAMPTZ NOT NULL DEFAULT now(),
    valid_until     TIMESTAMPTZ,
    -- Caps: how many total redemptions, how many per-tenant.
    max_redemptions INTEGER,
    max_per_tenant  INTEGER NOT NULL DEFAULT 1,
    -- Bookkeeping.
    redemptions_count INTEGER NOT NULL DEFAULT 0,
    -- 'ACTIVE' (within window + below cap) | 'PAUSED' (operator off-switch) |
    -- 'EXHAUSTED' (cap reached) | 'EXPIRED' (past valid_until).
    state           TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (state IN ('ACTIVE','PAUSED','EXHAUSTED','EXPIRED')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (code_normalized)
);

CREATE INDEX IF NOT EXISTS promo_codes_state_idx
    ON promo_codes (state) WHERE state = 'ACTIVE';

-- One redemption per (code, tenant). max_per_tenant enforces ceiling.
CREATE TABLE IF NOT EXISTS promo_redemptions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    promo_code_id   UUID NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    redeemed_by     UUID,
    -- For AMOUNT_OFF / CREDIT — actual cents applied (may differ from
    -- the code's value if partially applied — e.g. credit larger than
    -- current invoice).
    cents_applied   BIGINT,
    -- Free-form for downstream attribution.
    metadata        JSONB,
    redeemed_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS promo_redemptions_tenant_idx
    ON promo_redemptions (tenant_id, redeemed_at DESC);
CREATE INDEX IF NOT EXISTS promo_redemptions_code_idx
    ON promo_redemptions (promo_code_id, redeemed_at);
