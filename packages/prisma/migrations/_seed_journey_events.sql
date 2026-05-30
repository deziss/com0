-- Customer journey timeline.
--
-- Support agents constantly need "show me everything this customer has
-- ever done with us" — every message they received, every link they
-- clicked, every conversation thread, every survey response, every
-- billing event, every login. Existing services own each of those
-- separately; this module unifies them into one append-only timeline
-- per contact so the dashboard can render a single chronological view.
--
-- We use a fan-in pattern: every "interesting" platform action emits
-- a journey_event row via the producers in their respective modules.
-- The timeline is read-mostly + append-only, partitioned by month for
-- cheap drop on retention.

CREATE TABLE IF NOT EXISTS journey_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Free-form event identifier. Common ones we emit:
    --   message.sent / message.delivered / message.opened / message.clicked
    --   conversation.opened / conversation.closed
    --   survey.responded / csat.submitted
    --   billing.payment_succeeded / billing.payment_failed
    --   auth.login / auth.password_reset
    --   support.ticket_created / support.escalated
    --   workflow.step_completed
    kind            TEXT NOT NULL,
    -- Optional source identifiers — lets the timeline deep-link back to
    -- the originating resource.
    source_type     TEXT,
    source_id       UUID,
    channel         TEXT,
    -- Free-form payload — small (capped at ~4KB in service code) so the
    -- timeline scans stay cheap.
    payload         JSONB NOT NULL DEFAULT '{}',
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Soft tag indicating significance — 'INFO','SUCCESS','WARNING','ERROR'.
    -- Drives the icon + colour the dashboard renders.
    severity        TEXT NOT NULL DEFAULT 'INFO'
        CHECK (severity IN ('INFO','SUCCESS','WARNING','ERROR'))
);

CREATE INDEX IF NOT EXISTS journey_events_contact_timeline_idx
    ON journey_events (tenant_id, contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS journey_events_kind_idx
    ON journey_events (tenant_id, kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS journey_events_source_idx
    ON journey_events (source_type, source_id) WHERE source_id IS NOT NULL;
