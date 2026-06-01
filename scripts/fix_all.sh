#!/bin/bash
set -e

echo "Building initial schema.prisma from modules..."
cd packages/prisma && pnpm build && cd ../..

echo "Wiping database schema for a fresh migration..."
docker exec -i com0-postgres-1 psql -U com0 -d com0 -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO public;"

echo "Pushing Prisma modules to database..."
DATABASE_URL="postgresql://com0:com0@localhost:5435/com0" pnpm dlx prisma@5.22.0 db push --schema=packages/prisma/schema.prisma --accept-data-loss --skip-generate

echo "Applying all missing SQL definitions to the local database..."
cat packages/prisma/migrations/_seed_*.sql > /tmp/all_seeds.sql
docker exec -i com0-postgres-1 psql -U com0 -d com0 < /tmp/all_seeds.sql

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
