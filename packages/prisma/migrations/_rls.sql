-- Row-Level Security policies for multi-tenancy.
--
-- Applied after every Prisma migration via a post-migrate hook (see
-- packages/prisma/scripts/apply-rls.mjs).
--
-- Pattern:
--   1. Enable RLS on every tenant-scoped table.
--   2. Add a policy `tenant_isolation` that compares `tenant_id` to the
--      session GUC `app.current_tenant_id` set by the control-plane on every
--      request.
--   3. The control-plane uses a non-superuser DB role (`com0_app`) so RLS
--      cannot be bypassed; migrations + the outbox publisher use a separate
--      `com0_admin` role with BYPASSRLS.
--
-- This file is idempotent — safe to re-run.

-- Roles
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'com0_app') THEN
    CREATE ROLE com0_app NOINHERIT NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'com0_admin') THEN
    CREATE ROLE com0_admin NOINHERIT BYPASSRLS NOLOGIN;
  END IF;
END $$;

-- Helper: enable RLS + attach policy on a table.
CREATE OR REPLACE FUNCTION com0_apply_rls(table_name TEXT) RETURNS VOID AS $$
DECLARE
  pol_name TEXT := 'tenant_isolation_' || table_name;
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  EXECUTE format('DROP POLICY IF EXISTS %I ON %I', pol_name, table_name);
  EXECUTE format(
    'CREATE POLICY %I ON %I USING (tenant_id::text = current_setting(''app.current_tenant_id'', true))',
    pol_name, table_name
  );
END $$ LANGUAGE plpgsql;

-- Tenant-scoped tables that carry `tenant_id` directly.
SELECT com0_apply_rls(t) FROM unnest(ARRAY[
  'tenant_members',
  'sso_configs',
  'projects',
  'api_keys',
  'rate_limits',
  'budgets',
  'project_channels',
  'sender_identities',
  'message_templates',
  'template_versions',
  'contacts',
  'contact_lists',
  'segments',
  'suppression_entries',
  'messages',
  'conversations',
  'subscriptions',
  'invoices',
  'usage_records',
  'webhooks',
  'audit_events',
  'ai_agents',
  'agent_versions',
  'agent_tools',
  'agent_runs',
  'knowledge_bases',
  'knowledge_documents',
  'workflows',
  'workflow_versions',
  'workflow_runs'
]) AS t;
