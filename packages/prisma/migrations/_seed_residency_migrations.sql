-- Tenant data-residency migrations.
--
-- A tenant signs up in us-east-1, then six months later their
-- compliance officer says "we need our data in the EU". We move them.
-- This is harder than a snapshot-and-restore because traffic is live —
-- we run a phased migration:
--
--   1. PROVISION  — destination region creates an empty home for the
--                   tenant (Postgres schema + S3 buckets + Kafka
--                   namespace). No traffic.
--   2. BACKFILL   — historical rows ship across via logical
--                   replication. Source still serves live writes.
--   3. CUTOVER    — write path is paused for a few seconds; final
--                   delta replays; tenant.region flips to dest.
--   4. VERIFY     — sample reads on dest to confirm parity.
--   5. CLEANUP    — once verified, source rows are dropped after the
--                   regulatory retention window passes.
--
-- This row tracks where the migration is in that arc. The cutover
-- worker is external; we're the orchestration layer + audit trail.

CREATE TABLE IF NOT EXISTS residency_migrations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    source_region   TEXT NOT NULL,
    destination_region TEXT NOT NULL,
    -- Tracks which logical phase the migration is in.
    phase           TEXT NOT NULL DEFAULT 'PROVISION'
                    CHECK (phase IN ('PROVISION','BACKFILL','CUTOVER','VERIFY','CLEANUP','COMPLETED','FAILED','ROLLED_BACK')),
    -- Lag the operator sees during BACKFILL (how far behind the dest is).
    backfill_lag_seconds INT,
    -- Pre-cutover sanity: did we sample N rows from each table and
    -- confirm equality? Filled in during VERIFY.
    parity_checks_json JSONB,
    -- The instant we paused writes + flipped region.
    cutover_started_at TIMESTAMPTZ,
    cutover_completed_at TIMESTAMPTZ,
    -- Free-form journal — every phase change appends here so the
    -- compliance vault can render a full timeline.
    journal_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    requested_by    UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS residency_migrations_tenant_idx
    ON residency_migrations (tenant_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS residency_migrations_active_idx
    ON residency_migrations (tenant_id)
    WHERE phase NOT IN ('COMPLETED','FAILED','ROLLED_BACK');
