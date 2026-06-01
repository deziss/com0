import fs from 'fs';
import path from 'path';

function prismaTypeToSql(type: string, isId: boolean): string {
  if (isId && type.includes('String')) return 'UUID PRIMARY KEY DEFAULT gen_random_uuid()';
  if (type.includes('String')) return 'VARCHAR(255)';
  if (type.includes('Int')) return 'INTEGER';
  if (type.includes('Float') || type.includes('Decimal')) return 'DECIMAL';
  if (type.includes('Boolean')) return 'BOOLEAN';
  if (type.includes('DateTime')) return 'TIMESTAMPTZ';
  if (type.includes('Json')) return 'JSONB';
  return 'VARCHAR(255)';
}

const inputPath = path.join(__dirname, '../packages/prisma/modules/99_legacy_missing.prisma');
const outDir = path.join(__dirname, '../packages/prisma/migrations');

if (!fs.existsSync(inputPath)) {
  console.log('No 99_legacy_missing.prisma found.');
  process.exit(0);
}

const content = fs.readFileSync(inputPath, 'utf8');
const lines = content.split('\n');

let currentModel = '';
let currentFields: string[] = [];

for (const line of lines) {
  const modelMatch = line.match(/^model\s+([a-zA-Z0-9_]+)\s+{/);
  if (modelMatch) {
    currentModel = modelMatch[1];
    currentFields = [];
    continue;
  }

  if (currentModel && line.match(/^}/)) {
    // Generate seed file
    let sql = `-- Auto-generated seed file for ${currentModel}\n\n`;
    sql += `CREATE TABLE IF NOT EXISTS ${currentModel} (\n`;
    sql += currentFields.join(',\n') + '\n';
    sql += `);\n`;

    const seedPath = path.join(outDir, `_seed_${currentModel}.sql`);
    fs.writeFileSync(seedPath, sql, 'utf8');
    console.log(`Generated seed: _seed_${currentModel}.sql`);
    currentModel = '';
    continue;
  }

  if (currentModel) {
    // Match fields like:   fieldName Type @map("db_name")
    const fieldMatch = line.match(/^\s+([a-zA-Z0-9_]+)\s+([a-zA-Z0-9_\[\]\?]+)(.*)/);
    if (fieldMatch) {
      const fieldName = fieldMatch[1];
      const fieldType = fieldMatch[2];
      const rest = fieldMatch[3];
      
      let dbName = fieldName;
      const mapMatch = rest.match(/@map\("([^"]+)"\)/);
      if (mapMatch) {
        dbName = mapMatch[1];
      }
      
      const isId = rest.includes('@id');
      const sqlDef = `  ${dbName} ${prismaTypeToSql(fieldType, isId)}`;
      
      currentFields.push(sqlDef);
    }
  }
}
