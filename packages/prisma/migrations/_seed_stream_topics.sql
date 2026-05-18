-- Per-tenant stream topics + SASL credentials for the KoP bridge.
--
-- A "topic" is the customer-facing event stream a tenant subscribes to
-- with their existing Kafka client (through KoP) or Pulsar binary
-- protocol. Production wires these to actual Pulsar topics; the row
-- here is the tenant-facing metadata + audit anchor.

CREATE TABLE stream_topics (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  topic         TEXT         NOT NULL,         -- pulsar topic URL
  display_name  VARCHAR(120) NOT NULL,
  retention_ms  BIGINT       NOT NULL DEFAULT 604800000,  -- 7 days
  backlog       BIGINT       NOT NULL DEFAULT 0,
  subscriptions TEXT[]       NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ,
  UNIQUE (tenant_id, topic)
);

CREATE INDEX ix_stream_topics_tenant
  ON stream_topics (tenant_id) WHERE deleted_at IS NULL;

-- SASL/PLAIN credentials for KoP. Username is server-generated; we keep
-- only a hash of the password so the secret is shown to the operator
-- exactly once at creation time.
CREATE TABLE stream_credentials (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID         NOT NULL,
  label         VARCHAR(120) NOT NULL,
  username      VARCHAR(80)  NOT NULL UNIQUE,
  password_hash TEXT         NOT NULL,
  namespaces    TEXT[]       NOT NULL DEFAULT '{}',
  enabled       BOOLEAN      NOT NULL DEFAULT TRUE,
  last_used_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);

CREATE INDEX ix_stream_credentials_tenant
  ON stream_credentials (tenant_id) WHERE deleted_at IS NULL;
