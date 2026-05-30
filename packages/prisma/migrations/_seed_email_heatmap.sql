-- Email click heatmap.
--
-- email-tracking already records every open/click event. The heatmap
-- surface is the *aggregation* of those into a per-template, per-link
-- count + position rollup so the dashboard can render "this link was
-- clicked 42% of the time, and it's in the third paragraph".
--
-- We track three rollup grains:
--   • per (template_id, link_url)            — universal "where do
--                                              recipients click in this
--                                              template?"
--   • per (template_id, link_url, day)       — trend over time
--   • per (template_id, dom_zone)            — "header / hero / body /
--                                              footer" so marketers can
--                                              spot dead zones
--
-- Updated incrementally by a worker that drains email-tracking events;
-- idempotent via per-event id tracking so re-running is safe.

CREATE TABLE IF NOT EXISTS email_heatmap_link_totals (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    link_url        TEXT NOT NULL,
    -- 'header','hero','body','cta','footer','unknown' — assigned by the
    -- template editor when the link is authored.
    dom_zone        TEXT NOT NULL DEFAULT 'unknown',
    -- Total opens of any email rendering this template; we need the
    -- denominator separately because not every recipient is a clicker.
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    -- Distinct recipients who clicked. Helps separate "100 clicks from
    -- 100 people" from "100 clicks from 5 bots".
    unique_clickers BIGINT NOT NULL DEFAULT 0,
    first_click_at  TIMESTAMPTZ,
    last_click_at   TIMESTAMPTZ,
    UNIQUE (template_id, link_url)
);

CREATE INDEX IF NOT EXISTS email_heatmap_link_totals_template_idx
    ON email_heatmap_link_totals (template_id, clicks DESC);

CREATE TABLE IF NOT EXISTS email_heatmap_daily (
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    template_id     UUID NOT NULL,
    link_url        TEXT NOT NULL,
    day             DATE NOT NULL,
    opens           BIGINT NOT NULL DEFAULT 0,
    clicks          BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (template_id, link_url, day)
);

CREATE INDEX IF NOT EXISTS email_heatmap_daily_template_idx
    ON email_heatmap_daily (template_id, day DESC);

-- Idempotency cursor so the rollup worker doesn't double-count.
-- Tracks the last email-tracking event id we've processed per template.
CREATE TABLE IF NOT EXISTS email_heatmap_cursor (
    template_id     UUID PRIMARY KEY,
    last_event_id   UUID,
    last_event_at   TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
