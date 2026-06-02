-- Per-project channel enablement and provider binding.
-- A channel row says "project X can send EMAIL via provider SENDGRID
-- using credentials row Y." Multiple channels of the same kind can
-- coexist per project (e.g. two email providers for failover/LCR),
-- but only one may be is_primary at a time.

CREATE TABLE IF NOT EXISTS channels (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID          NOT NULL,
  project_id      UUID          NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind            VARCHAR(20)   NOT NULL
                                CHECK (kind IN
                                  ('EMAIL','SMS','WHATSAPP','RCS','VOICE',
                                   'PUSH','IN_APP','SOCIAL_DM')),
  provider        VARCHAR(40)   NOT NULL,   -- e.g. SENDGRID, TWILIO, META
  -- FK to provider_credentials; NULL = use tenant-level default
  credentials_id  UUID,
  is_primary      BOOLEAN       NOT NULL DEFAULT FALSE,
  is_enabled      BOOLEAN       NOT NULL DEFAULT TRUE,
  -- Routing weight for LCR load-balancing across providers (0–100)
  weight          SMALLINT      NOT NULL DEFAULT 100,
  -- Provider-specific config (subaccount_sid, from_domain, etc.).
  -- Credential values are envelope-encrypted at rest by the app layer.
  config_json     JSONB,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

-- Only one primary per project + channel kind at a time
CREATE UNIQUE INDEX IF NOT EXISTS channels_primary_unique
  ON channels (project_id, kind)
  WHERE is_primary AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS channels_project_kind_provider_unique
  ON channels (project_id, kind, provider);

CREATE INDEX IF NOT EXISTS channels_project_kind_idx ON channels (project_id, kind) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS channels_tenant_kind_idx ON channels (tenant_id, kind)  WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --
-- Per-channel send rate limits (enforced by the dispatcher).

CREATE TABLE IF NOT EXISTS channel_send_limits (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id  UUID        NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  "window"      VARCHAR(10) NOT NULL
              CHECK ("window" IN ('SECOND','MINUTE','HOUR','DAY')),
  max_count   INT         NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel_id, "window")
);

CREATE INDEX IF NOT EXISTS channel_send_limits_channel_id_idx ON channel_send_limits (channel_id);
