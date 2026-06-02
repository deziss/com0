-- Schema drift patch: adds columns that exist in seed SQL / service code
-- but are missing from the Prisma-generated schema (prisma db push only
-- creates the minimal columns defined in schema.prisma).
--
-- Run order: after migrate (prisma db push) and before control-plane starts.
-- All statements use IF NOT EXISTS so re-running is safe.

-- -----------------------------------------------------------------------
-- email_sender_domains: add SPF/DMARC tracking columns
-- (referenced by email-sender-auth.service.ts INSERT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE email_sender_domains
  ADD COLUMN IF NOT EXISTS spf_status      TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS dkim_status     TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS dmarc_status    TEXT NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS spf_expected    TEXT,
  ADD COLUMN IF NOT EXISTS dmarc_expected  TEXT,
  ADD COLUMN IF NOT EXISTS spf_observed    TEXT,
  ADD COLUMN IF NOT EXISTS dmarc_observed  TEXT,
  ADD COLUMN IF NOT EXISTS last_polled_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS verified_at     TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- email_dkim_keys: add lifecycle + key-size columns
-- (referenced by email-sender-auth.service.ts INSERT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE email_dkim_keys
  ADD COLUMN IF NOT EXISTS bit_length    INTEGER NOT NULL DEFAULT 2048,
  ADD COLUMN IF NOT EXISTS activated_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS retired_at    TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- knowledge_bases: add soft-delete + ingest metadata columns
-- (referenced by knowledge.service.ts SELECT/UPDATE queries)
-- -----------------------------------------------------------------------
ALTER TABLE knowledge_bases
  ADD COLUMN IF NOT EXISTS doc_count       INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_ingest_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at      TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- messages: add provider + ancillary columns used by logs.service.ts
-- -----------------------------------------------------------------------
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS provider      TEXT,
  ADD COLUMN IF NOT EXISTS campaign_id   UUID,
  ADD COLUMN IF NOT EXISTS body_preview  TEXT,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB;

-- -----------------------------------------------------------------------
-- message_templates: add flattened content columns used by
-- snapshots.service.ts rollback restore path.
-- (canonical form lives in template_versions; this is a write-through
--  cache for fast single-row restores)
-- -----------------------------------------------------------------------
ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS subject    TEXT,
  ADD COLUMN IF NOT EXISTS body_text  TEXT,
  ADD COLUMN IF NOT EXISTS body_html  TEXT,
  ADD COLUMN IF NOT EXISTS push_title TEXT,
  ADD COLUMN IF NOT EXISTS push_body  TEXT;

-- -----------------------------------------------------------------------
-- inbound_routing_rules: add match_json / action_json columns.
-- Two seed files define this table differently (_seed_inbound_routing.sql
-- has channel-based columns while _seed_routing_rules.sql has match_json).
-- Since CREATE TABLE IF NOT EXISTS means only the first seed wins, we
-- patch-in the columns from the other seed to ensure both are present.
-- -----------------------------------------------------------------------
ALTER TABLE inbound_routing_rules
  ADD COLUMN IF NOT EXISTS match_json   JSONB,
  ADD COLUMN IF NOT EXISTS action_json  JSONB;
