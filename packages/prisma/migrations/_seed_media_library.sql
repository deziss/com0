-- Brand media library.
--
-- Marketers want a single place to upload, tag, and reuse images + GIFs +
-- short video across templates, MMS, WhatsApp media, push images. The
-- uploads module already handles the raw S3 upload + signed URL flow;
-- this module is the *catalog* — display name, tags, folder, usage
-- references, dimensions/duration so the editor can validate at insert
-- time ("WhatsApp template requires a square image").
--
-- We don't store the bytes — those live in the existing storage_objects
-- table behind uploads. media_library_items is a metadata-only catalog
-- pointing into uploads via storage_object_id.

CREATE TABLE IF NOT EXISTS media_library_folders (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    parent_id       UUID REFERENCES media_library_folders(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    -- Materialized full path for breadcrumb rendering ("Brand/Logos/Q4").
    full_path       TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, full_path)
);

CREATE INDEX IF NOT EXISTS media_library_folders_tenant_idx
    ON media_library_folders (tenant_id, parent_id);

CREATE TABLE IF NOT EXISTS media_library_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    folder_id       UUID REFERENCES media_library_folders(id) ON DELETE SET NULL,
    -- The storage object holding the bytes. Owned by the uploads module.
    storage_object_id UUID NOT NULL,
    name            TEXT NOT NULL,
    -- 'IMAGE','GIF','VIDEO','AUDIO','DOCUMENT'.
    kind            TEXT NOT NULL CHECK (kind IN ('IMAGE','GIF','VIDEO','AUDIO','DOCUMENT')),
    mime_type       TEXT NOT NULL,
    bytes           BIGINT NOT NULL,
    -- Dimensions for IMAGE/GIF/VIDEO. NULL for AUDIO/DOCUMENT.
    width_px        INTEGER,
    height_px       INTEGER,
    duration_ms     INTEGER,
    -- SHA-256 of the file body. Reuploads of the same asset short-circuit
    -- to the existing storage_object_id, so we never store the same bytes
    -- twice.
    content_sha256  TEXT NOT NULL,
    tags            TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Optional alt text. Required for accessibility on email + dashboard.
    alt_text        TEXT,
    -- Reference counter — incremented when a template/campaign/etc.
    -- starts using this asset, decremented when the reference is removed.
    -- Soft-delete refuses to drop items with reference_count > 0.
    reference_count INTEGER NOT NULL DEFAULT 0,
    archived        BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID
);

CREATE INDEX IF NOT EXISTS media_library_items_folder_idx
    ON media_library_items (tenant_id, folder_id, archived);
CREATE INDEX IF NOT EXISTS media_library_items_tags_idx
    ON media_library_items USING GIN (tags);
CREATE UNIQUE INDEX IF NOT EXISTS media_library_items_dedupe_idx
    ON media_library_items (tenant_id, content_sha256) WHERE archived = FALSE;

-- Usage references — denormalized for "where is this asset used?" view.
CREATE TABLE IF NOT EXISTS media_library_references (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    item_id         UUID NOT NULL REFERENCES media_library_items(id) ON DELETE CASCADE,
    -- 'TEMPLATE','CAMPAIGN','WHATSAPP_TEMPLATE','PUSH_NOTIFICATION', etc.
    resource_type   TEXT NOT NULL,
    resource_id     UUID NOT NULL,
    -- Optional context inside the resource ("header image", "cta button").
    context         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (item_id, resource_type, resource_id, context)
);
