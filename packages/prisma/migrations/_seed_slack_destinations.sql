-- Slack notification destinations.
--
-- Operators wire one or more Slack incoming-webhook URLs per tenant
-- and route specific event topics to each. Common patterns:
--
--   • #status     ← incident.created, incident.updated, incident.resolved
--   • #billing    ← billing.budget_threshold, billing.invoice_paid
--   • #oncall     ← webhook.dlq.spike, dispatcher.circuit_open
--
-- The webhook URL is sensitive (anyone with it can post to the channel
-- as the integration), so we wrap it under the tenant DEK using the
-- secrets service. The plaintext only lives in the bridge worker's
-- memory at delivery time.

CREATE TABLE IF NOT EXISTS slack_destinations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- AES-256-GCM ciphertext + IV + tag, wrapped under the tenant DEK.
    webhook_cipher  TEXT NOT NULL,
    webhook_iv      TEXT NOT NULL,
    webhook_tag     TEXT NOT NULL,
    webhook_kid     TEXT NOT NULL,
    -- Destination metadata visible to the operator UI.
    channel_hint    TEXT,                              -- e.g. "#status"
    -- Topics this destination cares about. Empty = no fanout.
    topics          TEXT[] NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Health.
    last_delivery_at TIMESTAMPTZ,
    consecutive_fails INT NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS slack_destinations_tenant_idx
    ON slack_destinations (tenant_id, enabled);
