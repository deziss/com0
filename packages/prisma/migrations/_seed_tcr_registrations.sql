-- 10DLC TCR (The Campaign Registry) brand + campaign registration.
--
-- US carriers (AT&T, T-Mobile, Verizon) require A2P 10DLC messages to be
-- sent from numbers registered under a brand + campaign pair vetted by TCR.
-- Unregistered traffic is filtered, throttled, or blocked outright. This
-- table tracks our customers' brand/campaign submissions and their TCR
-- approval state so dispatchers can refuse to send for not-yet-approved
-- campaigns.
--
-- Workflow:
--   1. Tenant submits brand info via dashboard → row inserted, status PENDING.
--   2. Background poller calls TCR API, advances status (VETTED|REJECTED|
--      SUSPENDED) and stores the brand_id assigned by TCR.
--   3. Tenant submits campaign(s) under brand → campaign rows inserted.
--   4. Poller advances campaign state and DCA submissions per carrier.
--   5. SMS dispatcher checks campaign status before sending; rejects with
--      a clear error code if campaign not VETTED on the destination carrier.

CREATE TABLE IF NOT EXISTS tcr_brands (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    -- TCR-assigned brand id once vetting completes (BNNNNNN).
    tcr_brand_id        TEXT UNIQUE,
    legal_name          TEXT NOT NULL,
    brand_name          TEXT NOT NULL,
    entity_type         TEXT NOT NULL CHECK (entity_type IN
        ('PUBLIC_PROFIT','PRIVATE_PROFIT','NON_PROFIT','GOVERNMENT','SOLE_PROP')),
    ein                 TEXT,           -- tax id; null for sole-prop
    country             TEXT NOT NULL DEFAULT 'US',
    vertical            TEXT,           -- 'TECHNOLOGY','RETAIL', etc.
    website             TEXT,
    contact_email       TEXT NOT NULL,
    contact_phone       TEXT,
    -- 'PENDING' | 'VETTED' | 'UNVERIFIED' | 'REJECTED' | 'SUSPENDED'
    status              TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','VETTED','UNVERIFIED','REJECTED','SUSPENDED')),
    -- 'STANDARD' | 'ENHANCED' (the latter unlocks higher throughput tiers).
    vetting_class       TEXT NOT NULL DEFAULT 'STANDARD',
    vetting_score       INTEGER,        -- 0-100 from TCR
    rejection_reason    TEXT,
    submitted_at        TIMESTAMPTZ,
    vetted_at           TIMESTAMPTZ,
    last_polled_at      TIMESTAMPTZ,
    metadata_json       JSONB NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tcr_brands_tenant_idx
    ON tcr_brands (tenant_id, status);

CREATE TABLE IF NOT EXISTS tcr_campaigns (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           UUID NOT NULL,
    project_id          UUID,
    brand_id            UUID NOT NULL REFERENCES tcr_brands(id) ON DELETE CASCADE,
    -- TCR-assigned campaign id (CNNNNNN) once vetting completes.
    tcr_campaign_id     TEXT UNIQUE,
    use_case            TEXT NOT NULL CHECK (use_case IN
        ('MARKETING','MIXED','LOW_VOLUME','2FA','ACCOUNT_NOTIFICATION',
         'CUSTOMER_CARE','DELIVERY_NOTIFICATION','FRAUD_ALERT','HIGHER_EDUCATION',
         'POLITICAL','POLLING_VOTING','PUBLIC_SERVICE','SECURITY_ALERT','CHARITY')),
    sub_use_cases       TEXT[] NOT NULL DEFAULT '{}',
    description         TEXT NOT NULL,
    sample_messages     TEXT[] NOT NULL DEFAULT '{}',
    -- Opt-in flow disclosure required by TCR.
    opt_in_message      TEXT,
    opt_in_keywords     TEXT[] NOT NULL DEFAULT '{}',
    opt_out_message     TEXT,
    opt_out_keywords    TEXT[] NOT NULL DEFAULT ARRAY['STOP','UNSUBSCRIBE','QUIT','END','CANCEL'],
    help_message        TEXT,
    help_keywords       TEXT[] NOT NULL DEFAULT ARRAY['HELP','INFO'],
    embedded_link       BOOLEAN NOT NULL DEFAULT FALSE,
    embedded_phone      BOOLEAN NOT NULL DEFAULT FALSE,
    affiliate_marketing BOOLEAN NOT NULL DEFAULT FALSE,
    age_gated           BOOLEAN NOT NULL DEFAULT FALSE,
    -- 'PENDING' | 'ACTIVE' | 'EXPIRED' | 'REJECTED' | 'SUSPENDED'
    status              TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','ACTIVE','EXPIRED','REJECTED','SUSPENDED')),
    -- DCA (Direct Connect Aggregator) approval per carrier (AT&T, T-Mobile, etc.)
    dca_status_json     JSONB NOT NULL DEFAULT '{}',
    throughput_tier     TEXT,           -- 'T1'|'T2'|'T3'|'T4' from TCR
    rejection_reason    TEXT,
    submitted_at        TIMESTAMPTZ,
    activated_at        TIMESTAMPTZ,
    expires_at          TIMESTAMPTZ,
    last_polled_at      TIMESTAMPTZ,
    metadata_json       JSONB NOT NULL DEFAULT '{}',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tcr_campaigns_brand_idx
    ON tcr_campaigns (brand_id, status);
CREATE INDEX IF NOT EXISTS tcr_campaigns_poll_idx
    ON tcr_campaigns (status, last_polled_at NULLS FIRST)
    WHERE status IN ('PENDING','ACTIVE');

-- Mapping: which phone numbers belong to which campaign. SMS dispatcher
-- joins on this to gate sends. A number can serve exactly one campaign at
-- a time (TCR rule).
CREATE TABLE IF NOT EXISTS tcr_campaign_numbers (
    campaign_id     UUID NOT NULL REFERENCES tcr_campaigns(id) ON DELETE CASCADE,
    sender_id       UUID NOT NULL,
    assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (campaign_id, sender_id),
    UNIQUE (sender_id)
);
