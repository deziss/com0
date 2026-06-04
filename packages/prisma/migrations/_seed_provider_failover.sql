-- Provider priority chains per project + channel (LCR + failover)
CREATE TABLE IF NOT EXISTS provider_routing_chains (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  channel     TEXT NOT NULL,
  name        TEXT NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT false,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT prc_channel_ck CHECK (channel IN (
    'EMAIL','SMS','WHATSAPP','VOICE','PUSH','RCS')),
  UNIQUE (project_id, channel, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS prc_project_channel_default_ux
  ON provider_routing_chains(project_id, channel) WHERE is_default = true AND is_active = true;
CREATE INDEX IF NOT EXISTS prc_project_idx ON provider_routing_chains(project_id);

-- Ordered provider slots within a chain
CREATE TABLE IF NOT EXISTS provider_chain_slots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  chain_id        UUID NOT NULL REFERENCES provider_routing_chains(id) ON DELETE CASCADE,
  slot_order      INTEGER NOT NULL,
  provider        TEXT NOT NULL,
  weight          INTEGER NOT NULL DEFAULT 100,  -- for weighted round-robin within same order
  destination_filter TEXT,                       -- regex on to_number/to_email
  max_rps         INTEGER,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (chain_id, slot_order, provider)
);
CREATE INDEX IF NOT EXISTS pcs_chain_idx ON provider_chain_slots(chain_id, slot_order);

-- Circuit breaker state per provider (written by dispatchers)
CREATE TABLE IF NOT EXISTS provider_circuit_breakers (
  provider        TEXT NOT NULL,
  channel         TEXT NOT NULL,
  project_id      UUID NOT NULL,
  state           TEXT NOT NULL DEFAULT 'CLOSED',  -- CLOSED | OPEN | HALF_OPEN
  failure_count   INTEGER NOT NULL DEFAULT 0,
  success_count   INTEGER NOT NULL DEFAULT 0,
  last_failure_at TIMESTAMPTZ,
  opened_at       TIMESTAMPTZ,
  next_probe_at   TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, channel, project_id),
  CONSTRAINT pcb_state_ck CHECK (state IN ('CLOSED','OPEN','HALF_OPEN'))
);
CREATE INDEX IF NOT EXISTS pcb_state_idx ON provider_circuit_breakers(state) WHERE state != 'CLOSED';

-- Provider switch events (for audit + cost attribution)
CREATE TABLE IF NOT EXISTS provider_switch_events (
  id              UUID DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  channel         TEXT NOT NULL,
  message_id      UUID,
  from_provider   TEXT,
  to_provider     TEXT NOT NULL,
  reason          TEXT NOT NULL,   -- CIRCUIT_OPEN | RATE_LIMITED | ERROR | MANUAL | LCR
  slot_order      INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE IF NOT EXISTS provider_switch_events_default PARTITION OF provider_switch_events DEFAULT;
CREATE INDEX IF NOT EXISTS pse_project_idx ON provider_switch_events(project_id, created_at DESC);
