-- Media transcoder.
--
-- Channels have wildly different media constraints. WhatsApp template
-- images must be ≤5MB and JPEG/PNG. MMS caps depend on US carrier and
-- top out at 600KB. RCS allows video but ≤100MB. iOS recipients send
-- HEIC, which Android can't read.
--
-- This module tracks transcode jobs that take a source media item and
-- produce a normalized variant tagged with the *target channel + spec*
-- it satisfies. The variant lives in storage and is wired into the
-- media-library catalog via a `derived_from_id` pointer.
--
-- The transcoder *worker* itself is a Go service running ffmpeg /
-- libvips — we only model the job queue + variant registry here.

CREATE TABLE IF NOT EXISTS media_transcode_specs (
    id              TEXT PRIMARY KEY,
    description     TEXT NOT NULL,
    target_kind     TEXT NOT NULL CHECK (target_kind IN ('IMAGE','VIDEO','AUDIO')),
    -- Constraints encoded as JSON for flexibility.
    --   { max_bytes: 5000000, mime: 'image/jpeg', max_width_px: 1600,
    --     max_height_px: 1600, max_duration_ms: 15000 }
    constraints     JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stable spec catalog — seeded once with the well-known channel specs.
INSERT INTO media_transcode_specs (id, description, target_kind, constraints) VALUES
    ('whatsapp_template_image',
     'WhatsApp template image (≤5MB, JPEG/PNG, ≤1600px)',
     'IMAGE',
     '{"max_bytes":5000000,"mime":"image/jpeg","max_width_px":1600,"max_height_px":1600}'::jsonb),
    ('mms_us_image',
     'US MMS image (≤600KB JPEG)',
     'IMAGE',
     '{"max_bytes":600000,"mime":"image/jpeg","max_width_px":1280,"max_height_px":1280}'::jsonb),
    ('rcs_video',
     'RCS video (≤100MB H.264)',
     'VIDEO',
     '{"max_bytes":104857600,"mime":"video/mp4","max_duration_ms":60000}'::jsonb),
    ('push_image',
     'Push notification image (≤1MB)',
     'IMAGE',
     '{"max_bytes":1048576,"mime":"image/jpeg","max_width_px":1024,"max_height_px":512}'::jsonb)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS media_transcode_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    -- Source — must be a media_library_items row.
    source_item_id  UUID NOT NULL,
    spec_id         TEXT NOT NULL REFERENCES media_transcode_specs(id),
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED_ALREADY_OK'
    -- — SKIPPED is returned when the source already satisfies the spec.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED','SKIPPED_ALREADY_OK')),
    -- The transcoded output, if completed.
    derived_item_id UUID,
    -- ffmpeg/libvips stderr tail for debug, capped at 4KB.
    error_message   TEXT,
    duration_ms     INTEGER,
    triggered_by    UUID,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_item_id, spec_id)
);

CREATE INDEX IF NOT EXISTS media_transcode_jobs_due_idx
    ON media_transcode_jobs (state, created_at) WHERE state = 'QUEUED';
CREATE INDEX IF NOT EXISTS media_transcode_jobs_tenant_idx
    ON media_transcode_jobs (tenant_id, created_at DESC);
