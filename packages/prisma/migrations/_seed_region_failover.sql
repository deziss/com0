-- Region failover orchestration — drains a region and shifts tenant
-- routing to a healthy peer.
--
-- Two ways failover happens:
--   1. Manual: an operator declares "us-east-1 is bad, drain it to eu-west-1"
--      during an incident. We track that decision so it can be audited and
--      so the dashboard shows "in failover" status to enterprise tenants.
--   2. Automatic: the region-health watcher (already shipped) detects 3
--      consecutive failed heartbeats and proposes a failover plan; an
--      on-call must approve to execute (no auto-execute — too dangerous
--      for a system that handles billing/SMS).
--
-- A "plan" is: which source region, which target region, which tenants
-- (multi-region-enabled tenants only — others stay pinned), what services.
-- The "execution" is a state machine: PROPOSED → APPROVED → EXECUTING →
-- COMPLETED|FAILED|ROLLED_BACK. Each transition is timestamped so we can
-- compute RTO post-incident.
--
-- We deliberately do NOT store per-tenant route table here — that lives
-- in the gateway's tenant-region map (Kong plugin / Redis). This table
-- records the failover decision; the gateway plugin applies it.

CREATE TABLE IF NOT EXISTS region_failover_plans (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_region   TEXT NOT NULL,
    target_region   TEXT NOT NULL CHECK (target_region <> source_region),
    reason          TEXT NOT NULL,
    -- 'MANUAL' | 'AUTO_PROPOSED' (auto-detected by region-health watcher).
    trigger_source  TEXT NOT NULL DEFAULT 'MANUAL'
        CHECK (trigger_source IN ('MANUAL','AUTO_PROPOSED')),
    -- 'PROPOSED' | 'APPROVED' | 'EXECUTING' | 'COMPLETED' | 'FAILED' | 'ROLLED_BACK' | 'REJECTED'
    status          TEXT NOT NULL DEFAULT 'PROPOSED'
        CHECK (status IN ('PROPOSED','APPROVED','EXECUTING','COMPLETED','FAILED','ROLLED_BACK','REJECTED')),
    -- Subset of services to drain. Empty = drain ALL.
    services        TEXT[] NOT NULL DEFAULT '{}',
    -- Subset of tenant ids (multi-region only). Empty = drain ALL multi-region
    -- tenants. We never drain single-region tenants to a different region;
    -- those just see degraded service until source recovers (data residency).
    tenant_ids      UUID[] NOT NULL DEFAULT '{}',
    -- Tenants pinned to specific regions due to compliance (HIPAA/FedRAMP/
    -- EU residency) — populated automatically from tenant.metadata so the
    -- approver can see what they're locked out of moving.
    excluded_tenant_ids UUID[] NOT NULL DEFAULT '{}',
    proposed_by     UUID,
    proposed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_by     UUID,
    approved_at     TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    rolled_back_at  TIMESTAMPTZ,
    -- Free-form notes (incident ID, runbook link, on-call comms).
    notes           TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS region_failover_plans_status_idx
    ON region_failover_plans (status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS region_failover_plans_source_idx
    ON region_failover_plans (source_region, status);

-- Per-step trace within a plan execution: each tenant migration, each
-- service drain. Lets the on-call see exactly which tenants are still
-- mid-failover when the plan is at status=EXECUTING.
CREATE TABLE IF NOT EXISTS region_failover_steps (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id         UUID NOT NULL REFERENCES region_failover_plans(id) ON DELETE CASCADE,
    -- 'TENANT_DRAIN' | 'SERVICE_DRAIN' | 'QUEUE_DRAIN' | 'CUTOVER' | 'VERIFY' | 'ROLLBACK'
    step_type       TEXT NOT NULL,
    target_kind     TEXT NOT NULL,         -- 'tenant'|'service'|'queue'|'region'
    target_id       TEXT NOT NULL,
    -- 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED'
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','RUNNING','COMPLETED','FAILED','SKIPPED')),
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    error           TEXT,
    metadata_json   JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS region_failover_steps_plan_idx
    ON region_failover_steps (plan_id, status, created_at);
