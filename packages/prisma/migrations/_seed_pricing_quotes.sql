-- Pricing simulator / quote builder.
--
-- Sales reps and the marketing site's "Estimate your monthly cost"
-- calculator both need a deterministic way to price a hypothetical
-- send profile: 50k SMS to US + 20k WhatsApp utility to India + 10
-- voice-minute IVRs + 100k email. We persist saved quotes so a rep
-- can iterate on a deal across multiple calls without re-entering.
--
-- We don't replicate the entire rate-card here (sms-rate-cards module
-- owns that); the simulator references rate-card rows by id and snapshots
-- the resolved per-unit price into the quote_line so the saved quote
-- remains stable even if the rate card changes underneath.

CREATE TABLE IF NOT EXISTS pricing_quotes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- 'PROSPECT' (sales lead, no tenant yet — emailed via deal CRM) |
    -- 'TENANT' (existing customer quoting an expansion).
    quote_for       TEXT NOT NULL CHECK (quote_for IN ('PROSPECT','TENANT')),
    -- Sales-facing label for the quote ("Acme Q3 expansion estimate").
    name            TEXT NOT NULL,
    -- The plan tier the quote is built around. The base plan fee is
    -- added before line items.
    plan_id         UUID,
    -- Billing currency the customer wants quoted in. We FX-convert at
    -- quote time and snapshot the FX rate so the quote stays stable.
    currency        TEXT NOT NULL DEFAULT 'USD',
    fx_rate         DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    -- Discount applied to the *line items*, not the plan fee. Negotiable.
    discount_bps    INTEGER NOT NULL DEFAULT 0
        CHECK (discount_bps >= 0 AND discount_bps <= 5000),       -- max 50%
    -- Computed total (in `currency` * 100, integer cents). Refreshed on
    -- every save so the rep doesn't have to re-render to see the bottom
    -- line.
    monthly_total_cents BIGINT NOT NULL DEFAULT 0,
    annual_total_cents  BIGINT NOT NULL DEFAULT 0,
    -- 'DRAFT' (still editing) | 'SENT' (emailed to customer) |
    -- 'ACCEPTED' (signed) | 'EXPIRED' (TTL ran out).
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','SENT','ACCEPTED','EXPIRED')),
    expires_at      TIMESTAMPTZ,
    notes           TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pricing_quotes_tenant_idx
    ON pricing_quotes (tenant_id, created_at DESC) WHERE tenant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS pricing_quotes_status_idx
    ON pricing_quotes (status, expires_at);

CREATE TABLE IF NOT EXISTS pricing_quote_lines (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_id        UUID NOT NULL REFERENCES pricing_quotes(id) ON DELETE CASCADE,
    -- 'SMS' | 'EMAIL' | 'WHATSAPP' | 'VOICE' | 'PUSH' | 'ADDON'.
    channel         TEXT NOT NULL,
    -- e.g. country code for SMS, message category for WhatsApp.
    descriptor      TEXT NOT NULL,
    quantity        BIGINT NOT NULL CHECK (quantity >= 0),
    -- Snapshotted at quote-build time so the saved quote is stable even
    -- if the rate card changes later.
    unit_price_cents DOUBLE PRECISION NOT NULL,
    -- Rate card row we resolved this from. Optional — addon line items
    -- (dedicated IPs, premium support) don't have one.
    rate_card_id    UUID,
    sort_order      INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS pricing_quote_lines_quote_idx
    ON pricing_quote_lines (quote_id, sort_order);
