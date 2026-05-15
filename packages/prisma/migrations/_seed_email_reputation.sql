-- Email reputation + DNSBL (DNS blocklist) monitor.
--
-- An IP that lands on Spamhaus SBL, CBL, XBL, or PSBL bleeds delivery
-- everywhere within hours. Same goes for SORBS, Barracuda, SpamCop. We
-- can't afford to find this out from customer complaints — we have to
-- detect it ourselves and re-route around the blocked IP fast.
--
-- The reputation check worker walks every ACTIVE sending IP every
-- ~15 min, queries each configured DNSBL via the standard reversed-IP
-- TXT lookup, and records hits. Multiple consecutive hits on the same
-- (ip, dnsbl) tuple promote the IP's overall status to BLACKLISTED,
-- which removes it from the SMS/email LCR engine until cleared.
--
-- We track *historical* hits so the operator can answer "this IP got
-- listed Tuesday at 3am — what changed that day?" Bounce-rate
-- aggregations from email_dmarc_reports + dispatcher counters feed the
-- bigger-picture `email_ip_reputation_snapshots` rolled forward daily.

CREATE TABLE IF NOT EXISTS email_sending_ips (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- IPv4 or IPv6 address used for outbound SMTP.
    ip_address      TEXT NOT NULL UNIQUE,
    -- Pool name — 'shared', 'dedicated-<tenant>', 'warmup', etc.
    pool            TEXT NOT NULL DEFAULT 'shared',
    tenant_id       UUID,                       -- null for shared pool
    region          TEXT NOT NULL,
    -- 'ACTIVE' | 'WARMUP' | 'BLACKLISTED' | 'RETIRED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','WARMUP','BLACKLISTED','RETIRED','SUSPENDED')),
    -- 0–100 composite reputation score (computed daily).
    reputation_score INTEGER,
    last_scored_at  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_sending_ips_status_idx
    ON email_sending_ips (status, pool);

-- DNSBL providers we check. Operator-managed catalog.
CREATE TABLE IF NOT EXISTS email_dnsbl_providers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL UNIQUE,        -- 'spamhaus-sbl','sorbs-spam', etc.
    zone            TEXT NOT NULL,               -- e.g. 'sbl.spamhaus.org'
    -- Severity: 'CRITICAL' (auto-blacklist), 'WARNING' (alert only).
    severity        TEXT NOT NULL DEFAULT 'CRITICAL'
        CHECK (severity IN ('CRITICAL','WARNING')),
    -- Some DNSBLs report only fresh listings via TXT records; others
    -- via A records. The worker matches based on this.
    response_kind   TEXT NOT NULL DEFAULT 'A'    -- 'A'|'TXT'|'AAAA'
        CHECK (response_kind IN ('A','TXT','AAAA')),
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per-IP × per-DNSBL listing rows. UPSERT'd by the check worker. A new
-- listing inserts; clearing on a subsequent check sets cleared_at.
CREATE TABLE IF NOT EXISTS email_dnsbl_listings (
    ip_id           UUID NOT NULL REFERENCES email_sending_ips(id) ON DELETE CASCADE,
    provider_id     UUID NOT NULL REFERENCES email_dnsbl_providers(id) ON DELETE CASCADE,
    -- 'LISTED' | 'CLEARED' — current state.
    state           TEXT NOT NULL CHECK (state IN ('LISTED','CLEARED')),
    -- Response data from the DNS query for forensics.
    response_text   TEXT,
    first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    cleared_at      TIMESTAMPTZ,
    PRIMARY KEY (ip_id, provider_id)
);
CREATE INDEX IF NOT EXISTS email_dnsbl_listings_listed_idx
    ON email_dnsbl_listings (provider_id, state, last_seen_at DESC)
    WHERE state = 'LISTED';

-- Daily reputation rollup so the dashboard can chart score-over-time
-- without recomputing.
CREATE TABLE IF NOT EXISTS email_ip_reputation_snapshots (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ip_id           UUID NOT NULL REFERENCES email_sending_ips(id) ON DELETE CASCADE,
    snapshot_date   DATE NOT NULL,
    reputation_score INTEGER NOT NULL,
    bounce_rate     NUMERIC(5,4),                -- 0.0123 = 1.23%
    spam_rate       NUMERIC(5,4),
    dnsbl_hits      INTEGER NOT NULL DEFAULT 0,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (ip_id, snapshot_date)
);
CREATE INDEX IF NOT EXISTS email_ip_reputation_snapshots_ip_idx
    ON email_ip_reputation_snapshots (ip_id, snapshot_date DESC);
