-- Per-contact channel opt-in state with per-channel frequency cap +
-- quiet-hours override. Drives the preference center hosted page.

CREATE TABLE contact_channel_preferences (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID          NOT NULL,
  project_id          UUID          NOT NULL,
  contact_id          UUID          NOT NULL,
  channel             VARCHAR(20)   NOT NULL
                                    CHECK (channel IN
                                      ('EMAIL','SMS','WHATSAPP','PUSH',
                                       'VOICE','RCS','IN_APP')),
  opted_in            BOOLEAN       NOT NULL DEFAULT TRUE,
  frequency_cap_day   SMALLINT,     -- max sends per calendar day (NULL = unlimited)
  quiet_start         TIME,         -- local-time quiet window start
  quiet_end           TIME,         -- local-time quiet window end
  timezone            VARCHAR(60),  -- IANA tz, used to evaluate quiet window
  opted_in_at         TIMESTAMPTZ,
  opted_out_at        TIMESTAMPTZ,
  source              VARCHAR(60),  -- 'preference-page' | 'api' | 'import'
  metadata_json       JSONB,
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id, contact_id, channel)
);

CREATE INDEX ON contact_channel_preferences (tenant_id, project_id, contact_id);
CREATE INDEX ON contact_channel_preferences (tenant_id, project_id, channel, opted_in);

-- ------------------------------------------------------------------ --

CREATE TABLE contact_preference_history (
  id            UUID DEFAULT gen_random_uuid(),
  tenant_id     UUID        NOT NULL,
  preference_id UUID        NOT NULL
                            REFERENCES contact_channel_preferences(id)
                            ON DELETE CASCADE,
  changed_field VARCHAR(40) NOT NULL,
  old_value     TEXT,
  new_value     TEXT,
  changed_by    VARCHAR(60),
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, changed_at)
) PARTITION BY RANGE (changed_at);

CREATE TABLE contact_preference_history_default
  PARTITION OF contact_preference_history DEFAULT;

CREATE INDEX ON contact_preference_history (tenant_id, preference_id, changed_at DESC);

-- ------------------------------------------------------------------ --
-- One-time tokens for the hosted preference-center page link.
-- Emailed to contacts; expires 7 days after issue.

CREATE TABLE preference_page_tokens (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  project_id  UUID        NOT NULL,
  contact_id  UUID        NOT NULL,
  token       VARCHAR(64) UNIQUE NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON preference_page_tokens (token) WHERE used_at IS NULL;
CREATE INDEX ON preference_page_tokens (tenant_id, contact_id);
-- Sweep index for expired unused tokens
CREATE INDEX ON preference_page_tokens (expires_at) WHERE used_at IS NULL;
