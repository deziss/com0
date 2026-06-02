const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

async function main() {
  const client = new Client({ connectionString: 'postgresql://com0:com0@localhost:5435/com0' });
  await client.connect();

  const migrationsDir = path.join(__dirname, 'migrations');
  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.startsWith('_seed_') && f.endsWith('.sql'))
    .sort();

  console.log(`Found ${files.length} seed files.`);

  // Let's run each seed file
  for (const file of files) {
    const filePath = path.join(migrationsDir, file);
    const sql = fs.readFileSync(filePath, 'utf8');
    try {
      await client.query(sql);
      console.log(`✅ Success: ${file}`);
    } catch (err) {
      console.error(`❌ Error in ${file}: ${err.message}`);
    }
  }

  await client.end();
}

main().catch(console.error);
