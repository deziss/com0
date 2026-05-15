-- Lookup cache. Phone + email lookup results are stable enough that a
-- 7-day cache pays for itself many times over (LRN dips and provider
-- API calls cost real money). We key on `cache_key` (tenant-scoped)
-- so each customer sees their own results, and we keep the result blob
-- as JSONB so the schema doesn't need to track which fields a given
-- provider returned.

CREATE TABLE IF NOT EXISTS lookup_cache (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id    UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cache_key     TEXT NOT NULL,                -- "phone:+1555..." or "email:alice@..."
    result_json   JSONB NOT NULL,
    cached_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, cache_key)
);

CREATE INDEX IF NOT EXISTS lookup_cache_age_idx
    ON lookup_cache (cached_at);
