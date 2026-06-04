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
  ADD COLUMN IF NOT EXISTS document_count       INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_ingest_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at      TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- messages: add provider + ancillary columns used by logs.service.ts
-- -----------------------------------------------------------------------
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS provider      TEXT,
  ADD COLUMN IF NOT EXISTS campaign_id   UUID,
  ADD COLUMN IF NOT EXISTS body_preview  TEXT,
  ADD COLUMN IF NOT EXISTS failure_code  TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS conversation_id UUID,
  ADD COLUMN IF NOT EXISTS provider_kind TEXT,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB,
  ADD COLUMN IF NOT EXISTS payload_json  JSONB,
  ADD COLUMN IF NOT EXISTS rendered_json JSONB,
  ADD COLUMN IF NOT EXISTS sender_identity_id UUID,
  ADD COLUMN IF NOT EXISTS read_at       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS template_version_id UUID,
  ADD COLUMN IF NOT EXISTS scheduled_for TIMESTAMPTZ;

-- -----------------------------------------------------------------------
-- message_templates: add flattened content columns used by
-- snapshots.service.ts rollback restore path.
-- (canonical form lives in template_versions; this is a write-through
--  cache for fast single-row restores)
-- -----------------------------------------------------------------------
ALTER TABLE message_templates
  ADD COLUMN IF NOT EXISTS channel       TEXT,
  ADD COLUMN IF NOT EXISTS locale        TEXT,
  ADD COLUMN IF NOT EXISTS subject       TEXT,
  ADD COLUMN IF NOT EXISTS body_text     TEXT,
  ADD COLUMN IF NOT EXISTS body_html     TEXT,
  ADD COLUMN IF NOT EXISTS push_title    TEXT,
  ADD COLUMN IF NOT EXISTS push_body     TEXT,
  ADD COLUMN IF NOT EXISTS metadata_json JSONB;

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

-- -----------------------------------------------------------------------
-- Add columns missing from prisma db push but required by raw SQL queries
-- -----------------------------------------------------------------------
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS project_id UUID,
  ADD COLUMN IF NOT EXISTS template_id UUID;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS project_id UUID;

ALTER TABLE billing_credits
  ADD COLUMN IF NOT EXISTS amount_micros_usd BIGINT;

ALTER TABLE billing_refunds
  ADD COLUMN IF NOT EXISTS invoice_id UUID;

ALTER TABLE usage_records
  ADD COLUMN IF NOT EXISTS provider VARCHAR(40);

ALTER TABLE email_bounce_events
  ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;

ALTER TABLE sso_configs
  ADD COLUMN IF NOT EXISTS enabled BOOLEAN;

ALTER TABLE cascade_executions
  ADD COLUMN IF NOT EXISTS rule_set_id UUID,
  ADD COLUMN IF NOT EXISTS status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS steps_sent INT DEFAULT 0;

ALTER TABLE cascade_step_executions
  ADD COLUMN IF NOT EXISTS execution_id UUID;

ALTER TABLE fx_rates
  ADD COLUMN IF NOT EXISTS rate NUMERIC;

ALTER TABLE ai_agents
  ADD COLUMN IF NOT EXISTS tools_json JSONB;

ALTER TABLE email_domain_check_log
  ADD COLUMN IF NOT EXISTS record_id TEXT;

ALTER TABLE conversation_sla_breaches
  ADD COLUMN IF NOT EXISTS project_id UUID;

-- -----------------------------------------------------------------------
-- users: add handle column used by notes mention resolution
-- -----------------------------------------------------------------------
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS handle TEXT;

-- -----------------------------------------------------------------------
-- analytics_events: used by conversion-funnels service
-- -----------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS analytics_events (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID         NOT NULL,
  project_id     UUID         NOT NULL,
  contact_id     UUID,
  recipient_id   UUID,
  event          TEXT         NOT NULL,
  campaign_id    UUID,
  link_url       TEXT,
  channel        TEXT,
  source         TEXT,
  metadata_json  JSONB        NOT NULL DEFAULT '{}',
  occurred_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

ALTER TABLE analytics_events
  ADD COLUMN IF NOT EXISTS event        TEXT,
  ADD COLUMN IF NOT EXISTS campaign_id  UUID,
  ADD COLUMN IF NOT EXISTS link_url     TEXT;

CREATE INDEX IF NOT EXISTS analytics_events_tenant_project_occurred
  ON analytics_events (tenant_id, project_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS analytics_events_recipient
  ON analytics_events (tenant_id, project_id, recipient_id, occurred_at DESC);

-- -----------------------------------------------------------------------
-- Add missing unique constraints referenced by ON CONFLICT clauses
-- -----------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dnc_entries_hashed_registry_hash_key') THEN
    ALTER TABLE dnc_entries_hashed ADD CONSTRAINT dnc_entries_hashed_registry_hash_key UNIQUE (registry_id, hash_full);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dnc_entries_registry_phone_key') THEN
    ALTER TABLE dnc_entries ADD CONSTRAINT dnc_entries_registry_phone_key UNIQUE (registry_id, phone_number);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_tenant_idempotency_key ON usage_records (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS dlq_messages_tenant_idempotency_key ON dlq_messages (tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS dlq_messages_message_id_unique ON dlq_messages (message_id);
CREATE UNIQUE INDEX IF NOT EXISTS messages_project_idempotency_key ON messages (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Fix UNIQUE NULLS NOT DISTINCT constraints on daily aggregates (needed for ON CONFLICT in NestJS services)
DO $$
BEGIN
  -- csat_daily
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'csat_daily_tenant_project_day_channel_agent_key') THEN
    ALTER TABLE csat_daily DROP CONSTRAINT csat_daily_tenant_project_day_channel_agent_key;
  END IF;
  ALTER TABLE csat_daily ADD CONSTRAINT csat_daily_tenant_project_day_channel_agent_key UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, day, channel, agent_id);

  -- deflection_daily
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deflection_daily_tenant_project_day_channel_agent_key') THEN
    ALTER TABLE deflection_daily DROP CONSTRAINT deflection_daily_tenant_project_day_channel_agent_key;
  END IF;
  ALTER TABLE deflection_daily ADD CONSTRAINT deflection_daily_tenant_project_day_channel_agent_key UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, day, channel, agent_id);
END $$;

