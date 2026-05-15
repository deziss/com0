-- Email sender authentication: domain ownership + DKIM/SPF/DMARC.
--
-- Email deliverability hangs on three DNS records:
--
--   SPF    — TXT on @ that authorizes our sending IPs.
--   DKIM   — TXT on selectors._domainkey that publishes our public signing
--            key. We sign every outgoing message with the matching private
--            key; receivers verify against the published pubkey.
--   DMARC  — TXT on _dmarc that tells receivers what to do with mail that
--            fails SPF/DKIM (none/quarantine/reject) and where to send
--            aggregate reports.
--
-- Lifecycle:
--   1. Tenant adds a sending domain → row inserted (status PENDING).
--   2. We generate a DKIM keypair, derive expected SPF + DMARC values,
--      and surface a "Add these DNS records" panel to the user.
--   3. A poller dig's for the records every ~15 minutes. When all three
--      match, status flips to VERIFIED.
--   4. Daily DMARC aggregate reports (RUA) land in our inbox, get parsed,
--      and append-only rows go into dmarc_reports. Customers see "94% of
--      mail authenticated last week" in the dashboard.
--
-- Why store the private key encrypted in-row: rotation. Customers rotate
-- DKIM keys every 6 months for crypto hygiene; we need both the OLD key
-- (to keep signing during the cutover window) and the NEW key. Keys are
-- envelope-encrypted with the tenant DEK before storage.

CREATE TABLE IF NOT EXISTS email_sender_domains (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    domain          TEXT NOT NULL,
    -- 'PENDING' | 'PARTIAL' | 'VERIFIED' | 'FAILED' | 'SUSPENDED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','PARTIAL','VERIFIED','FAILED','SUSPENDED')),
    -- Per-record verification state. Each is 'pending'|'ok'|'mismatch'.
    spf_status      TEXT NOT NULL DEFAULT 'pending',
    dkim_status     TEXT NOT NULL DEFAULT 'pending',
    dmarc_status    TEXT NOT NULL DEFAULT 'pending',
    -- The values we expect to see in DNS.
    spf_expected    TEXT,
    dmarc_expected  TEXT,
    -- Most recent observed DNS contents (for the UI "we see X" panel).
    spf_observed    TEXT,
    dmarc_observed  TEXT,
    last_polled_at  TIMESTAMPTZ,
    verified_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, domain)
);
CREATE INDEX IF NOT EXISTS email_sender_domains_poll_idx
    ON email_sender_domains (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','PARTIAL','VERIFIED');

-- DKIM keypairs: one row per selector. Keep old keys (status='RETIRED')
-- around for 60 days so trailing in-flight mail still verifies.
CREATE TABLE IF NOT EXISTS email_dkim_keys (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
    selector        TEXT NOT NULL,           -- e.g. 'com0-1' (rotates per generation)
    public_key      TEXT NOT NULL,           -- base64 RSA public key (no header/footer)
    -- Envelope-encrypted private key (AES-GCM with tenant DEK).
    private_key_enc TEXT NOT NULL,
    bit_length      INTEGER NOT NULL DEFAULT 2048
        CHECK (bit_length IN (1024, 2048)),
    -- 'ACTIVE' (currently signing) | 'PENDING' (rotated in, not signing yet)
    --   | 'RETIRED' (still valid for trailing verification, ≤60d old)
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','ACTIVE','RETIRED')),
    activated_at    TIMESTAMPTZ,
    retired_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain_id, selector)
);
CREATE INDEX IF NOT EXISTS email_dkim_keys_domain_idx
    ON email_dkim_keys (domain_id, status);

-- DMARC aggregate reports parsed from RUA mailbox.
CREATE TABLE IF NOT EXISTS email_dmarc_reports (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id       UUID NOT NULL REFERENCES email_sender_domains(id) ON DELETE CASCADE,
    reporting_org   TEXT NOT NULL,           -- e.g. 'google.com','outlook.com'
    report_id       TEXT NOT NULL,           -- the report's own id (used for dedup)
    range_begin     TIMESTAMPTZ NOT NULL,
    range_end       TIMESTAMPTZ NOT NULL,
    -- Per-source-IP aggregate counts: JSON array of { ip, count, spfPass,
    -- dkimPass, dmarcPass, disposition }.
    records         JSONB NOT NULL DEFAULT '[]',
    total_messages  INTEGER NOT NULL DEFAULT 0,
    pass_count      INTEGER NOT NULL DEFAULT 0,
    fail_count      INTEGER NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (domain_id, reporting_org, report_id)
);
CREATE INDEX IF NOT EXISTS email_dmarc_reports_domain_idx
    ON email_dmarc_reports (domain_id, range_end DESC);
