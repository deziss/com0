-- Per-project custom fields.
--
-- Contacts and messages have canonical built-in columns (email, phone,
-- first_name, etc.). Every customer also wants to attach their own
-- domain-specific fields — "subscription tier", "VIN", "policy
-- number". We let projects define a schema of custom fields and store
-- the values as JSONB on the relevant resource.
--
-- Schema is per (project, resource_type). Values live in JSONB columns
-- already present on the resource tables (contacts.metadata,
-- messages.metadata). This service is the type registry + validator.

CREATE TABLE IF NOT EXISTS custom_field_schemas (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- 'CONTACT','MESSAGE','CONVERSATION','TEMPLATE'.
    resource_type   TEXT NOT NULL CHECK (resource_type IN
        ('CONTACT','MESSAGE','CONVERSATION','TEMPLATE')),
    -- snake_case identifier the API + dashboard use.
    key             TEXT NOT NULL,
    -- Human-readable label shown in the editor.
    label           TEXT NOT NULL,
    description     TEXT,
    -- 'STRING','NUMBER','BOOLEAN','DATE','EMAIL','PHONE','URL',
    -- 'ENUM','MULTI_ENUM','JSON'.
    kind            TEXT NOT NULL CHECK (kind IN
        ('STRING','NUMBER','BOOLEAN','DATE','EMAIL','PHONE','URL','ENUM','MULTI_ENUM','JSON')),
    -- For ENUM / MULTI_ENUM: the allowed values list.
    -- For NUMBER: { min, max, step }.
    -- For STRING / URL: { maxLength, pattern }.
    constraints     JSONB NOT NULL DEFAULT '{}',
    required        BOOLEAN NOT NULL DEFAULT FALSE,
    -- Whether the field shows up in the import-mapper auto-suggest.
    indexed         BOOLEAN NOT NULL DEFAULT FALSE,
    -- Whether the field is treated as PII for DSR / encryption purposes.
    pii             BOOLEAN NOT NULL DEFAULT FALSE,
    -- Display order in the editor.
    display_order   INTEGER NOT NULL DEFAULT 100,
    -- Archived fields hide from the editor but values are preserved.
    archived        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (project_id, resource_type, key)
);

CREATE INDEX IF NOT EXISTS custom_field_schemas_lookup_idx
    ON custom_field_schemas (project_id, resource_type, archived);
