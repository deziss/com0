import { Client } from 'pg';

const DB_URL = process.env.DATABASE_URL || 'postgresql://com0:com0@localhost:5435/com0';

async function main() {
  const client = new Client({ connectionString: DB_URL });
  await client.connect();

  console.log("--- TABLE: csat_daily ---");
  const constraints = await client.query(`
    SELECT conname, pg_get_constraintdef(oid) as def
    FROM pg_constraint
    WHERE conrelid = 'csat_daily'::regclass;
  `);
  console.log(JSON.stringify(constraints.rows, null, 2));

  const indexes = await client.query(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE tablename = 'csat_daily';
  `);
  console.log(JSON.stringify(indexes.rows, null, 2));

  console.log("\n--- TABLE: deflection_daily ---");
  const defConstraints = await client.query(`
    SELECT conname, pg_get_constraintdef(oid) as def
    FROM pg_constraint
    WHERE conrelid = 'deflection_daily'::regclass;
  `);
  console.log(JSON.stringify(defConstraints.rows, null, 2));

  const defIndexes = await client.query(`
    SELECT indexname, indexdef
    FROM pg_indexes
    WHERE tablename = 'deflection_daily';
  `);
  console.log(JSON.stringify(defIndexes.rows, null, 2));

  await client.end();
}

main().catch(console.error);
