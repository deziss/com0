const { Client } = require('pg');

async function main() {
  const client = new Client({ connectionString: 'postgresql://com0:com0@localhost:5435/com0' });
  await client.connect();

  const tenantsRes = await client.query('SELECT id, name, slug FROM tenants');
  console.log('--- Tenants ---');
  console.log(tenantsRes.rows);

  const projectsRes = await client.query('SELECT id, tenant_id, name, slug FROM projects');
  console.log('--- Projects ---');
  console.log(projectsRes.rows);

  await client.end();
}

main().catch(console.error);
