#!/bin/bash
set -e

echo "Building initial schema.prisma from modules..."
cd packages/prisma && pnpm build && cd ../..

echo "Validating schema before touching the database..."
DATABASE_URL="postgresql://com0:com0@localhost:5435/com0" pnpm dlx prisma@5.22.0 validate --schema=packages/prisma/schema.prisma || { echo "❌ Schema validation failed! Aborting database wipe."; exit 1; }

echo "Wiping database schema for a fresh migration..."
docker exec -i com0-postgres-1 psql -U com0 -d com0 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO public;"

echo "Pushing Prisma modules to database..."
DATABASE_URL="postgresql://com0:com0@localhost:5435/com0" pnpm dlx prisma@5.22.0 db push --schema=packages/prisma/schema.prisma --accept-data-loss --skip-generate

echo "Dropping legacy tables to allow recreate with full columns..."
DROP_SQL="DROP TABLE IF EXISTS ab_assignments, agent_availability_log, agent_workload, billing_credits, billing_refunds, invoice_lines, email_bounce_events, email_suppression_entries, email_bounce_rate_buckets, message_events, message_events_default, campaign_messages, channel_quota_allocations, consent_records, contact_timeline_events, contact_timeline_pins, project_suppressions, csat_daily, deflection_daily, outbox_messages, provider_health, consent_grants, email_domain_check_log, email_tracking_events, impersonation_sessions, knowledge_search_logs, link_policies, cascade_executions, cascade_step_executions, presence_state, fx_rates, provider_switch_events, rcs_send_events, short_link_clicks, stir_shaken_token_log, plan_features, voice_ivr_trace, saml_idp_configs, saml_sp_configs, sender_identities, sender_identity_events, sender_identity_verifications, ai_agents, message_templates, messages, email_sender_domains, knowledge_bases, dnc_entries, dnc_entries_hashed, dnc_registries, dnc_tenant_subscriptions, dnc_block_events, analytics_events, dlq_messages, usage_records CASCADE;"
docker exec -i com0-postgres-1 psql -U com0 -d com0 -c "$DROP_SQL"

echo "Applying all missing SQL definitions to the local database..."
cat packages/prisma/migrations/_seed_*.sql packages/prisma/migrations/_patch_*.sql > packages/prisma/all_seeds.sql
docker exec -i com0-postgres-1 psql -U com0 -d com0 < packages/prisma/all_seeds.sql

echo "Introspecting database to generate unified Prisma models..."
DATABASE_URL="postgresql://com0:com0@localhost:5435/com0" pnpm dlx prisma@5.22.0 db pull --schema=packages/prisma/schema.prisma

echo "Extracting the newly pulled schema changes..."
# Run the TS script to sync schema.prisma back into modules/*.prisma
npx tsx scripts/sync_prisma_modules.ts

echo "Rebuilding schema.prisma from modules..."
cd packages/prisma && pnpm build && cd ../..

echo "Running audit script again..."
npx tsx scripts/audit_raw_sql.ts > audit_raw_sql_result.txt 2>&1

echo "DONE! All legacy SQL files are loaded, Prisma modules are synced, and audit is complete."
