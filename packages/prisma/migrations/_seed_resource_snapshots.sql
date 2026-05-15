-- Generic resource snapshots — versioning for rollback.
--
-- Lots of platform tables already track versions implicitly (the
-- audit log captures every write, the template table has a separate
-- version row). This is the cross-cutting "snapshot any resource +
-- restore later" surface. The motivation is the inevitable Friday-
-- afternoon "I just edited the wrong agent prompt, can we revert?"
-- moment.
--
-- We cover the high-traffic resources (template / agent / webhook /
-- routing rule / sender / saved reply); each row stores the entire
-- state at snapshot time. Restore is a separate flow that the
-- service mediates so we can refuse rollback when a column shape has
-- since changed.

CREATE TABLE IF NOT EXISTS resource_snapshots (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    resource_type   TEXT NOT NULL CHECK (resource_type IN
        ('TEMPLATE','AGENT','WEBHOOK','ROUTING_RULE','SENDER','SAVED_REPLY')),
    resource_id     UUID NOT NULL,
    -- The full state at snapshot time. Schema-light so each resource
    -- type can carry its own keys; the rollback path validates shape.
    snapshot_json   JSONB NOT NULL,
    -- Why we took this snapshot. Helps the picker UI render context.
    reason          TEXT NOT NULL CHECK (reason IN
        ('PRE_EDIT','PRE_DELETE','PRE_ROLLBACK','MANUAL','SCHEDULED')),
    -- For PRE_ROLLBACK rows: which earlier snapshot was being restored.
    rolled_back_from UUID REFERENCES resource_snapshots(id) ON DELETE SET NULL,
    actor_id        UUID,
    actor_kind      TEXT NOT NULL DEFAULT 'OPERATOR',
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS resource_snapshots_resource_idx
    ON resource_snapshots (resource_type, resource_id, created_at DESC);
CREATE INDEX IF NOT EXISTS resource_snapshots_tenant_recent_idx
    ON resource_snapshots (tenant_id, created_at DESC);
