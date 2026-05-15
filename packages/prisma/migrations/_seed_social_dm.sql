-- Social DM platform accounts (per project)
CREATE TABLE IF NOT EXISTS social_dm_accounts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id          UUID NOT NULL,
  platform            TEXT NOT NULL,
  display_name        TEXT NOT NULL,
  platform_account_id TEXT NOT NULL,
  credentials_enc     BYTEA,
  webhook_secret      TEXT,
  status              TEXT NOT NULL DEFAULT 'ACTIVE',
  scopes              TEXT[] NOT NULL DEFAULT '{}',
  metadata_json       JSONB NOT NULL DEFAULT '{}',
  token_expires_at    TIMESTAMPTZ,
  last_webhook_at     TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT social_dm_platform_ck CHECK (platform IN (
    'INSTAGRAM','MESSENGER','TELEGRAM','LINE','X','DISCORD','SLACK_CONNECT')),
  CONSTRAINT social_dm_status_ck  CHECK (status IN (
    'ACTIVE','SUSPENDED','TOKEN_EXPIRED','DISCONNECTED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS social_dm_accounts_project_platform_account_ux
  ON social_dm_accounts(project_id, platform, platform_account_id);
CREATE INDEX IF NOT EXISTS social_dm_accounts_project_idx ON social_dm_accounts(project_id);

-- Inbound routing rules per account
CREATE TABLE IF NOT EXISTS social_dm_routing_rules (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id              UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  priority                INTEGER NOT NULL DEFAULT 0,
  match_keywords          TEXT[] NOT NULL DEFAULT '{}',
  match_user_tags         TEXT[] NOT NULL DEFAULT '{}',
  default_assignee_id     UUID,
  auto_reply_template_id  UUID,
  conversation_tag        TEXT,
  is_active               BOOLEAN NOT NULL DEFAULT true,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_dm_routing_account_priority_idx
  ON social_dm_routing_rules(account_id, priority) WHERE is_active = true;

-- Normalized sender profiles (one per platform user per account)
CREATE TABLE IF NOT EXISTS social_dm_sender_profiles (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  platform_user_id TEXT NOT NULL,
  display_name     TEXT,
  username         TEXT,
  avatar_url       TEXT,
  follower_count   INTEGER,
  contact_id       UUID,
  first_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata_json    JSONB NOT NULL DEFAULT '{}',
  UNIQUE (account_id, platform_user_id)
);
CREATE INDEX IF NOT EXISTS social_dm_profiles_contact_idx
  ON social_dm_sender_profiles(contact_id) WHERE contact_id IS NOT NULL;

-- Per-account daily send quota (platform-enforced limits)
CREATE TABLE IF NOT EXISTS social_dm_send_quota (
  account_id    UUID PRIMARY KEY REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  quota_date    DATE NOT NULL DEFAULT CURRENT_DATE,
  sends_today   INTEGER NOT NULL DEFAULT 0,
  daily_limit   INTEGER NOT NULL DEFAULT 1000,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Token refresh log for expiring OAuth tokens
CREATE TABLE IF NOT EXISTS social_dm_token_refreshes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES social_dm_accounts(id) ON DELETE CASCADE,
  outcome     TEXT NOT NULL,
  error_msg   TEXT,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT social_dm_refresh_outcome_ck CHECK (outcome IN ('SUCCESS','FAILED','REVOKED'))
);
CREATE INDEX IF NOT EXISTS social_dm_token_refreshes_account_idx
  ON social_dm_token_refreshes(account_id, refreshed_at);
