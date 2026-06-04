-- RCS (Rich Communication Services) via Google RBM
CREATE TABLE IF NOT EXISTS rcs_accounts (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  project_id            UUID NOT NULL,
  agent_id              TEXT NOT NULL,
  display_name          TEXT NOT NULL,
  description           TEXT,
  logo_url              TEXT,
  brand_color           TEXT,
  status                TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
  credentials_enc       BYTEA,
  sms_fallback_enabled  BOOLEAN NOT NULL DEFAULT true,
  sms_fallback_sender_id UUID,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rcs_accounts_status_ck CHECK (status IN (
    'PENDING_VERIFICATION','VERIFIED','SUSPENDED','DEACTIVATED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS rcs_accounts_agent_id_ux ON rcs_accounts(agent_id);
CREATE INDEX IF NOT EXISTS rcs_accounts_project_idx ON rcs_accounts(project_id);

-- Rich card / carousel templates
CREATE TABLE IF NOT EXISTS rcs_rich_cards (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES rcs_accounts(id) ON DELETE CASCADE,
  project_id      UUID NOT NULL,
  name            TEXT NOT NULL,
  card_type       TEXT NOT NULL DEFAULT 'STANDALONE',
  card_width      TEXT NOT NULL DEFAULT 'MEDIUM',
  media_url       TEXT,
  media_type      TEXT,
  media_height    TEXT NOT NULL DEFAULT 'MEDIUM',
  title           TEXT,
  description     TEXT,
  suggestions     JSONB NOT NULL DEFAULT '[]',
  carousel_cards  JSONB NOT NULL DEFAULT '[]',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT rcs_card_type_ck   CHECK (card_type   IN ('STANDALONE','CAROUSEL')),
  CONSTRAINT rcs_card_width_ck  CHECK (card_width  IN ('SMALL','MEDIUM')),
  CONSTRAINT rcs_card_height_ck CHECK (media_height IN ('SHORT','MEDIUM','TALL'))
);
CREATE INDEX IF NOT EXISTS rcs_rich_cards_account_idx ON rcs_rich_cards(account_id);

-- RCS capability cache (TTL-based, checked before every send)
CREATE TABLE IF NOT EXISTS rcs_capability_cache (
  phone_e164  TEXT PRIMARY KEY,
  has_rcs     BOOLEAN NOT NULL,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS rcs_capability_expires_idx ON rcs_capability_cache(expires_at);

-- RCS send events for analytics
CREATE TABLE IF NOT EXISTS rcs_send_events (
  id          UUID DEFAULT gen_random_uuid(),
  project_id  UUID NOT NULL,
  account_id  UUID NOT NULL,
  message_id  UUID,
  phone_e164  TEXT NOT NULL,
  card_id     UUID,
  status      TEXT NOT NULL,
  fallback_to TEXT,
  provider_event_id TEXT,
  sent_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, sent_at)
) PARTITION BY RANGE (sent_at);
CREATE TABLE IF NOT EXISTS rcs_send_events_default PARTITION OF rcs_send_events DEFAULT;
CREATE INDEX IF NOT EXISTS rcs_send_events_project_idx ON rcs_send_events(project_id, sent_at);
