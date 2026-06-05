-- Com0 — Postgres initialization
-- Runs once on first container start. Creates supporting databases and
-- enables required extensions on the primary `com0` database.

CREATE DATABASE com0_shadow;
CREATE DATABASE langfuse;
CREATE DATABASE temporal;
CREATE DATABASE keycloak;

\c com0;

CREATE EXTENSION IF NOT EXISTS pgcrypto;       -- gen_random_uuid, encryption helpers
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pg_trgm;        -- fuzzy search on names
CREATE EXTENSION IF NOT EXISTS citext;         -- case-insensitive emails
CREATE EXTENSION IF NOT EXISTS btree_gin;      -- composite indexes for jsonb
CREATE EXTENSION IF NOT EXISTS vector;         -- pgvector for embeddings (start vector DB)

-- Citus is optional locally; un-comment when you want to test sharding.
-- CREATE EXTENSION IF NOT EXISTS citus;

-- Replication slot for Supabase Realtime + Debezium CDC.
SELECT pg_create_logical_replication_slot('com0_realtime', 'pgoutput')
WHERE NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = 'com0_realtime');
