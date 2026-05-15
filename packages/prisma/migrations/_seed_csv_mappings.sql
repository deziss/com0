-- CSV column-mapping templates for bulk imports.
--
-- The `bulk` module accepts a CSV of contacts or messages. The hard part for
-- non-technical operators is mapping the CSV's arbitrary column headers to
-- Com0's canonical field names ("Email Address" → email, "Cell" → phone,
-- "First" → firstName).
--
-- This table stores *named mapping templates* a user can create once and
-- reuse across uploads — "Salesforce export", "Mailchimp list", etc.  The
-- inference engine auto-suggests a template when it detects a familiar header
-- fingerprint.

CREATE TABLE IF NOT EXISTS csv_mappings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- 'CONTACT' | 'MESSAGE' — which import type this mapping targets.
    target_type     TEXT NOT NULL CHECK (target_type IN ('CONTACT','MESSAGE')),
    -- JSON object: { csvHeader: canonicalField }.
    -- canonicalField can be a dot-path for nested fields ("address.city")
    -- or a special transform hint ("phone:e164", "date:iso8601").
    column_map      JSONB NOT NULL,
    -- Which headers were present when this mapping was saved. Used to
    -- compute the fingerprint for auto-suggest.
    source_headers  TEXT[] NOT NULL,
    last_used_at    TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS csv_mappings_tenant_idx
    ON csv_mappings (tenant_id, target_type, created_at DESC);
