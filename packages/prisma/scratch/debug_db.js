const { Client } = require('pg');

async function main() {
  const client = new Client({ connectionString: 'postgresql://com0:com0@localhost:5435/com0' });
  await client.connect();

  console.log('--- TABLE STRUCTURE OF agent_availability_log ---');
  const tableInfo = await client.query(`
    SELECT table_name, is_partitioned 
    FROM information_schema.tables 
    WHERE table_name = 'agent_availability_log'
  `);
  console.log(tableInfo.rows);

  console.log('--- TRIGGERS ON agent_availability ---');
  const triggers = await client.query(`
    SELECT trigger_name, event_manipulation, action_statement, action_orientation
    FROM information_schema.triggers
    WHERE event_object_table = 'agent_availability'
  `);
  console.log(triggers.rows);

  await client.end();
}

main().catch(console.error);
