-- Push notification credentials per project/platform
CREATE TABLE IF NOT EXISTS push_credentials (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  app_id          TEXT NOT NULL,
  platform        TEXT NOT NULL,
  credentials_enc BYTEA NOT NULL,
  is_active       BOOLEAN NOT NULL DEFAULT true,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_cred_platform_ck CHECK (platform IN ('FCM','APNS','HMS','SAFARI','WEBPUSH')),
  UNIQUE (project_id, app_id, platform)
);
CREATE INDEX IF NOT EXISTS push_credentials_project_idx ON push_credentials(project_id);

-- Device token registry
CREATE TABLE IF NOT EXISTS push_device_tokens (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL,
  contact_id          UUID,
  platform            TEXT NOT NULL,
  token               TEXT NOT NULL,
  app_id              TEXT NOT NULL,
  environment         TEXT NOT NULL DEFAULT 'PRODUCTION',
  device_id           TEXT,
  device_name         TEXT,
  app_version         TEXT,
  os_version          TEXT,
  locale              TEXT,
  timezone            TEXT,
  is_active           BOOLEAN NOT NULL DEFAULT true,
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  registered_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  deactivated_at      TIMESTAMPTZ,
  deactivation_reason TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_token_platform_ck CHECK (platform IN (
    'FCM_ANDROID','FCM_WEB','APNS_IOS','APNS_MACOS','HMS','SAFARI','WEBPUSH')),
  CONSTRAINT push_token_env_ck CHECK (environment IN ('PRODUCTION','SANDBOX'))
);
CREATE UNIQUE INDEX IF NOT EXISTS push_tokens_token_app_active_ux
  ON push_device_tokens(token, app_id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS push_tokens_contact_idx
  ON push_device_tokens(contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS push_tokens_project_idx ON push_device_tokens(project_id);
CREATE INDEX IF NOT EXISTS push_tokens_last_seen_idx ON push_device_tokens(last_seen_at);

-- Topic / segment subscriptions
CREATE TABLE IF NOT EXISTS push_topic_subscriptions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id    UUID NOT NULL,
  token_id      UUID NOT NULL REFERENCES push_device_tokens(id) ON DELETE CASCADE,
  topic         TEXT NOT NULL,
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (token_id, topic)
);
CREATE INDEX IF NOT EXISTS push_topic_subs_project_topic_idx
  ON push_topic_subscriptions(project_id, topic);

-- Lightweight send event log (drives unregistered-token cleanup)
CREATE TABLE IF NOT EXISTS push_send_events (
  id                UUID DEFAULT gen_random_uuid(),
  project_id        UUID NOT NULL,
  token_id          UUID NOT NULL,
  message_id        UUID,
  status            TEXT NOT NULL,
  provider_response TEXT,
  sent_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT push_send_status_ck CHECK (status IN (
    'SENT','DELIVERED','FAILED','UNREGISTERED','RATE_LIMITED')),
  PRIMARY KEY (id, sent_at)
) PARTITION BY RANGE (sent_at);
CREATE TABLE IF NOT EXISTS push_send_events_default PARTITION OF push_send_events DEFAULT;
CREATE INDEX IF NOT EXISTS push_send_events_token_idx ON push_send_events(token_id, sent_at);
