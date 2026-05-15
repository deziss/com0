-- Inbound MMS / media attachment storage.
--
-- Attachments arrive on three channels — MMS (SMS with media), email
-- (inline + non-inline), WhatsApp (media messages), social DMs. We
-- normalize them into a single `message_attachments` table so the
-- conversation pane renders them the same regardless of source.
--
-- The actual blob lives in S3 (or MinIO for self-host). This row only
-- holds the metadata + a reference. Signed URLs are minted on read,
-- 15-minute TTL — long enough for the dashboard to display, short
-- enough that scraping the underlying object store is impractical.
--
-- Inbound flow:
--   1. Provider webhook (Twilio MMS, SES inbound, etc) lands at the
--      inbound-receiver service.
--   2. Receiver downloads the media to S3, computes the SHA-256, and
--      INSERTs an attachment row referencing the S3 key.
--   3. The Message row's `payloadJson.attachmentIds` lists the rows.
--
-- Virus-scan plumbing: `scan_status` defaults to PENDING; an async
-- worker picks up rows in (PENDING, scanning_at IS NULL) and runs
-- ClamAV. The dashboard refuses to render previews for status =
-- INFECTED rows.

CREATE TABLE IF NOT EXISTS message_attachments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    message_id      UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    direction       TEXT NOT NULL CHECK (direction IN ('INBOUND','OUTBOUND')),
    s3_bucket       TEXT NOT NULL,
    s3_key          TEXT NOT NULL,
    size_bytes      BIGINT NOT NULL,
    content_type    TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    filename        TEXT,
    width           INT,
    height          INT,
    duration_ms     INT,
    scan_status     TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (scan_status IN ('PENDING', 'CLEAN', 'INFECTED', 'ERROR')),
    scan_detail     TEXT,
    scanned_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS message_attachments_message_idx
    ON message_attachments (message_id);
CREATE INDEX IF NOT EXISTS message_attachments_tenant_idx
    ON message_attachments (tenant_id, project_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS message_attachments_dedup_idx
    ON message_attachments (project_id, sha256, message_id);
