-- Short URL service + per-recipient click tracking.
--
-- Links in SMS/WhatsApp/email are shortened through our domain so we can:
--   1. Fit in the 160-char SMS budget.
--   2. Track individual clicks (who clicked, when, from where).
--   3. Rotate destination without re-sending (link rot mitigation).
--   4. Enforce expiry (compliance: don't track recipients indefinitely).
--
-- Per-project custom domains ('lnk.acme.com') are supported via a CNAME
-- + TLS wildcard cert workflow identical to the sender domain onboarding.
-- Fallback: shared domain 'c0.link'.
--
-- Click events are lightweight rows here then batched into ClickHouse
-- for analytics. We intentionally do NOT store the full User-Agent or
-- IP in Postgres (PII) — only a coarse geo bucket and a truncated hash
-- of the IP for dedup.

CREATE TABLE IF NOT EXISTS short_links (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- The slug appended to the domain, e.g. 'aBc3x'.
    slug            TEXT NOT NULL,
    -- Which custom (or shared) domain hosts this slug.
    domain          TEXT NOT NULL DEFAULT 'c0.link',
    destination_url TEXT NOT NULL,
    -- Optional UTM params to append when redirecting.
    utm_source      TEXT,
    utm_medium      TEXT,
    utm_campaign    TEXT,
    utm_content     TEXT,
    -- Parent message this link was embedded in (nullable for standalone links).
    message_id      UUID,
    -- Campaign/template reference for attribution.
    campaign_id     UUID,
    -- Per-recipient personalization: if set, this link was generated for one
    -- specific contact (allows click→contact attribution without tokens).
    contact_id      UUID,
    -- 'ACTIVE' | 'EXPIRED' | 'DISABLED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','EXPIRED','DISABLED')),
    expires_at      TIMESTAMPTZ,
    click_count     BIGINT NOT NULL DEFAULT 0,
    unique_click_count BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain, slug)
);
CREATE INDEX IF NOT EXISTS short_links_project_status_idx
    ON short_links (project_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS short_links_message_idx
    ON short_links (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS short_links_contact_idx
    ON short_links (contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS short_links_expiry_idx
    ON short_links (expires_at) WHERE status = 'ACTIVE' AND expires_at IS NOT NULL;

-- Per-click events. Kept for 90 days then purged (configurable via
-- per-project retention policy).
CREATE TABLE IF NOT EXISTS short_link_clicks (
    id              UUID DEFAULT gen_random_uuid(),
    link_id         UUID NOT NULL REFERENCES short_links(id) ON DELETE CASCADE,
    contact_id      UUID,
    -- Coarse geo only (country + region code). No city.
    country_code    TEXT,
    region_code     TEXT,
    -- Truncated: first 3 octets of IPv4 only (e.g. '203.0.113.x').
    ip_prefix       TEXT,
    -- 'WEB' | 'MOBILE_APP' | 'EMAIL_CLIENT' | 'UNKNOWN'
    client_type     TEXT NOT NULL DEFAULT 'UNKNOWN',
    -- Whether this was the first click from this ip_prefix+link combo.
    is_unique       BOOLEAN NOT NULL DEFAULT FALSE,
    clicked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (id, clicked_at)
) PARTITION BY RANGE (clicked_at);
-- Monthly partitions created by the maintenance worker.
CREATE TABLE IF NOT EXISTS short_link_clicks_default
    PARTITION OF short_link_clicks DEFAULT;
CREATE INDEX IF NOT EXISTS short_link_clicks_link_idx
    ON short_link_clicks (link_id, clicked_at DESC);
CREATE INDEX IF NOT EXISTS short_link_clicks_contact_idx
    ON short_link_clicks (contact_id, clicked_at DESC)
    WHERE contact_id IS NOT NULL;
