-- DNC (Do Not Call) registry sync — Federal DNC + state DNCs + tenant
-- per-list DNCs. Voice + SMS dispatchers check this on every outbound
-- send to avoid TCPA penalties (US ~$500–1500/violation).
--
-- The Federal DNC list has ~250M numbers; we don't store the whole list
-- inline — instead we sync against the FTC's data-download endpoint and
-- store hashed entries (SHA-256 of E.164) for O(1) lookup. Hashing also
-- side-steps having to declare PII residency for the list itself; we
-- treat the hash table as opaque salts.
--
-- State DNCs (Texas, Pennsylvania, Florida, etc.) are smaller and we
-- store full numbers; per-state ops can opt in.
--
-- Tenant-specific suppression already lives in the existing `suppressions`
-- module. The DNC tables here are the *external registry* — orthogonal to
-- the tenant's own opt-out list.

CREATE TABLE IF NOT EXISTS dnc_registries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Identifier ('us_federal','us_state_tx','us_state_ca','wireless_only').
    code            TEXT NOT NULL UNIQUE,
    display_name    TEXT NOT NULL,
    -- 'FEDERAL' | 'STATE' | 'WIRELESS' | 'INDUSTRY' (per-industry e.g. healthcare)
    kind            TEXT NOT NULL CHECK (kind IN ('FEDERAL','STATE','WIRELESS','INDUSTRY')),
    -- Country code (US, CA, UK, AU...).
    country         TEXT NOT NULL,
    region          TEXT,                       -- state/province if applicable
    -- 'ACTIVE' | 'DISABLED' (turned off platform-wide, kept for history)
    status          TEXT NOT NULL DEFAULT 'ACTIVE',
    -- How we ingest. 'API_PULL' (FTC), 'CSV_IMPORT' (state DNCs),
    -- 'STREAMING' (a few states stream deltas via SFTP), 'MANUAL'.
    sync_mode       TEXT NOT NULL DEFAULT 'API_PULL',
    -- URL or other endpoint identifier used by the sync worker.
    sync_endpoint   TEXT,
    -- Default action: 'BLOCK' (refuse send), 'WARN' (flag in audit only).
    default_action  TEXT NOT NULL DEFAULT 'BLOCK'
        CHECK (default_action IN ('BLOCK','WARN')),
    -- Encrypted credentials for paid registry access (FTC charges by area
    -- code; tenants license access). Envelope-encrypted with platform key.
    auth_credentials_enc TEXT,
    last_sync_at    TIMESTAMPTZ,
    last_sync_count INTEGER,
    last_sync_error TEXT,
    -- Schedule: ISO-8601 duration. 'P1D' = daily, 'P1W' = weekly.
    sync_interval   TEXT NOT NULL DEFAULT 'P1D',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Federal DNC entries (and large state lists) stored as hashes for
-- privacy + storage efficiency. Lookups: hash the candidate number and
-- check existence.
CREATE TABLE IF NOT EXISTS dnc_entries_hashed (
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- SHA-256(E.164) → first 8 hex digits + full 32-byte hash. Prefix
    -- partitions reduce hot rows; index seeks find the full hash.
    hash_prefix     TEXT NOT NULL,
    hash_full       BYTEA NOT NULL,
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (registry_id, hash_full)
);
CREATE INDEX IF NOT EXISTS dnc_entries_hashed_prefix_idx
    ON dnc_entries_hashed (hash_prefix);

-- Smaller state DNCs (and the wireless-block list) stored as plaintext
-- E.164 because they're tens of thousands of rows, not millions.
CREATE TABLE IF NOT EXISTS dnc_entries (
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    phone_number    TEXT NOT NULL,             -- E.164
    added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Some registries publish per-entry metadata (industry exemptions etc.).
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    PRIMARY KEY (registry_id, phone_number)
);
CREATE INDEX IF NOT EXISTS dnc_entries_number_idx
    ON dnc_entries (phone_number);

-- Per-tenant DNC overrides: tenant can opt out of consulting a specific
-- registry (rare — usually mandated by law) or opt INTO industry-specific
-- ones (e.g. healthcare org consents to the wireless-only block).
CREATE TABLE IF NOT EXISTS dnc_tenant_subscriptions (
    tenant_id       UUID NOT NULL,
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- 'BLOCK' | 'WARN' | 'IGNORE' (override the registry default).
    action          TEXT NOT NULL DEFAULT 'BLOCK'
        CHECK (action IN ('BLOCK','WARN','IGNORE')),
    -- Justification (compliance audit reads this).
    reason          TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, registry_id)
);

-- Audit trail of DNC checks performed: every "blocked because on DNC"
-- decision writes here so we can prove compliance in a TCPA suit.
CREATE TABLE IF NOT EXISTS dnc_block_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID,
    registry_id     UUID NOT NULL REFERENCES dnc_registries(id) ON DELETE CASCADE,
    -- We DO NOT store the phone number here — we'd be re-PII-ing the DNC
    -- list. Store only the hash prefix so we can correlate without
    -- accumulating a copy of the DNC list per check.
    hash_prefix     TEXT NOT NULL,
    channel         TEXT NOT NULL,
    action          TEXT NOT NULL,             -- 'BLOCK' | 'WARN'
    blocked_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dnc_block_events_tenant_idx
    ON dnc_block_events (tenant_id, blocked_at DESC);
CREATE INDEX IF NOT EXISTS dnc_block_events_sweep_idx
    ON dnc_block_events (blocked_at);
