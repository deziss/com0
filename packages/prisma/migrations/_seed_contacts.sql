-- Contact identity hub: unified recipient record across all channels.
-- One contact = one real person/entity; multiple channel identifiers
-- (email, phone, WhatsApp, social handles) hang off the same row.
-- Segmentation, consent, timeline, and cascade preferences all FK here.

CREATE TABLE contacts (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  external_id       VARCHAR(255),         -- caller-supplied stable ID
  email             VARCHAR(320),
  email_verified    BOOLEAN       NOT NULL DEFAULT FALSE,
  phone_e164        VARCHAR(20),
  phone_verified    BOOLEAN       NOT NULL DEFAULT FALSE,
  whatsapp_e164     VARCHAR(20),
  first_name        VARCHAR(100),
  last_name         VARCHAR(100),
  full_name         VARCHAR(200),         -- denormalised, updated on write
  locale            VARCHAR(10),
  timezone          VARCHAR(60),
  avatar_url        TEXT,
  attributes        JSONB         NOT NULL DEFAULT '{}',
  tags              TEXT[]        NOT NULL DEFAULT '{}',
  unsubscribed      BOOLEAN       NOT NULL DEFAULT FALSE,
  unsubscribed_at   TIMESTAMPTZ,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

-- Project-scoped unique constraints (soft-deleted rows excluded)
CREATE UNIQUE INDEX contacts_email_unique
  ON contacts (tenant_id, project_id, lower(email))
  WHERE deleted_at IS NULL AND email IS NOT NULL;

CREATE UNIQUE INDEX contacts_phone_unique
  ON contacts (tenant_id, project_id, phone_e164)
  WHERE deleted_at IS NULL AND phone_e164 IS NOT NULL;

CREATE UNIQUE INDEX contacts_external_id_unique
  ON contacts (tenant_id, project_id, external_id)
  WHERE deleted_at IS NULL AND external_id IS NOT NULL;

CREATE INDEX ON contacts (tenant_id, project_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX ON contacts (tenant_id, project_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- GIN index for JSONB attribute queries ("find all contacts where tier = VIP")
CREATE INDEX ON contacts USING GIN (attributes)
  WHERE deleted_at IS NULL;

-- Full-name tsvector for keyword search
CREATE INDEX ON contacts USING GIN (
  to_tsvector('english', coalesce(full_name,'') || ' ' || coalesce(email,''))
) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE contact_lists (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  project_id  UUID        NOT NULL,
  name        VARCHAR(120) NOT NULL,
  description VARCHAR(280),
  contact_count INT       NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);

CREATE INDEX ON contact_lists (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE contact_list_members (
  list_id    UUID        NOT NULL REFERENCES contact_lists(id) ON DELETE CASCADE,
  contact_id UUID        NOT NULL REFERENCES contacts(id)      ON DELETE CASCADE,
  added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, contact_id)
);

CREATE INDEX ON contact_list_members (contact_id);
