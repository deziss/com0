-- Webhook event transformations — Svix-class pipeline on outbound hooks.
--
-- Why customers want this: Com0 fires a canonical event payload (e.g.
-- `{ type: "message.delivered", data: {...} }`) for every state change.
-- But the customer's receiving service often wants a *specific* shape:
-- - skip events of type X
-- - rename `data.contact.id` → `recipientId`
-- - map provider name from 'twilio' → 'TWILIO_US'
-- - drop the message body for HIPAA scope
--
-- Without this pipeline they'd have to write a glue Lambda. With it, they
-- author a small filter+map expression in our DSL (a tiny JSONPath +
-- inline JS object syntax, sandboxed) and we apply it on every outbound
-- webhook fire.
--
-- Why we keep transforms versioned: it's a real production-shaping
-- mechanism — a bad transform silently breaks billing downstream. Every
-- save is a new version; deploy reuses the active version id captured at
-- "applied" time so an in-flight retry doesn't surprise-flip to a new
-- transform.

CREATE TABLE IF NOT EXISTS webhook_transforms (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    -- Optional: pin this transform to a single webhook endpoint. NULL =
    -- applies to every webhook the project fires that isn't pinned.
    webhook_id      UUID,
    name            TEXT NOT NULL,
    description     TEXT,
    -- Subset of event types this transform applies to (e.g.
    -- ['message.delivered','message.failed']). Empty = all events.
    event_types     TEXT[] NOT NULL DEFAULT '{}',
    -- The currently-active version. NULL until first apply.
    active_version_id UUID,
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, project_id, name)
);
CREATE INDEX IF NOT EXISTS webhook_transforms_project_idx
    ON webhook_transforms (tenant_id, project_id, enabled);
CREATE INDEX IF NOT EXISTS webhook_transforms_webhook_idx
    ON webhook_transforms (webhook_id) WHERE webhook_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS webhook_transform_versions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transform_id    UUID NOT NULL REFERENCES webhook_transforms(id) ON DELETE CASCADE,
    version         INTEGER NOT NULL,
    -- Optional filter expression. Returns truthy to keep, falsy to drop.
    --   "data.amount > 100"
    --   "data.contact.country == 'US'"
    filter_expr     TEXT,
    -- The mapping. Either:
    --  - "map": { renamePaths: {"old.path":"new.path"}, drop: [...] }
    --  - "templateJson": full Handlebars JSON template applied to the
    --     canonical event, output replaces the body verbatim.
    transform_spec  JSONB NOT NULL,
    -- 'DRAFT' | 'APPLIED' | 'ARCHIVED' — APPLIED is the live version.
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT','APPLIED','ARCHIVED')),
    -- Optional dry-run results from the dashboard "test against last N events".
    sample_result   JSONB,
    notes           TEXT,
    applied_at      TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (transform_id, version)
);
CREATE INDEX IF NOT EXISTS webhook_transform_versions_idx
    ON webhook_transform_versions (transform_id, status, version DESC);

-- Optional: per-event firing log. Useful when "my webhook stopped getting
-- event X" and we need to prove whether a transform filtered it out.
-- Sweep after 7d.
CREATE TABLE IF NOT EXISTS webhook_transform_applications (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    transform_id    UUID NOT NULL REFERENCES webhook_transforms(id) ON DELETE CASCADE,
    version_id      UUID NOT NULL REFERENCES webhook_transform_versions(id) ON DELETE CASCADE,
    event_type      TEXT NOT NULL,
    -- 'kept' | 'dropped' | 'errored'
    outcome         TEXT NOT NULL,
    error           TEXT,
    applied_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS webhook_transform_applications_sweep_idx
    ON webhook_transform_applications (applied_at);
CREATE INDEX IF NOT EXISTS webhook_transform_applications_transform_idx
    ON webhook_transform_applications (transform_id, applied_at DESC);
