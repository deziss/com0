import * as fs from 'fs';

const log = fs.readFileSync('audit_raw_sql_result.txt', 'utf-8');

const missingRelations = new Set<string>();
const missingColumns = new Map<string, Set<string>>(); // table -> columns

const lines = log.split('\n');

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  if (line.includes('Message: relation')) {
    const match = line.match(/relation "([^"]+)" does not exist/);
    if (match) {
      missingRelations.add(match[1]);
    }
  } else if (line.includes('Message: column')) {
    let match = line.match(/column "([^"]+)" of relation "([^"]+)" does not exist/);
    if (match) {
      const col = match[1];
      const table = match[2];
      if (!missingColumns.has(table)) missingColumns.set(table, new Set());
      missingColumns.get(table)!.add(col);
    } else {
      match = line.match(/column "([^"]+)" does not exist/);
      if (match) {
        const col = match[1];
        // Look at the query to guess the table
        const queryLine = lines[i + 1] || '';
        const tableMatch = queryLine.match(/FROM\s+([a-zA-Z0-9_]+)/i) || queryLine.match(/INSERT INTO\s+([a-zA-Z0-9_]+)/i) || queryLine.match(/UPDATE\s+([a-zA-Z0-9_]+)/i);
        if (tableMatch) {
          const table = tableMatch[1];
          if (!missingColumns.has(table)) missingColumns.set(table, new Set());
          missingColumns.get(table)!.add(col);
        }
      } else {
        match = line.match(/column ([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+) does not exist/);
        if (match) {
          const col = match[2];
          // alias is match[1], try to find table for alias
          const queryLine = lines[i + 1] || '';
          const aliasRegex = new RegExp(`(?:FROM|JOIN)\\s+([a-zA-Z0-9_]+)\\s+(?:AS\\s+)?${match[1]}\\b`, 'i');
          const tableMatch = queryLine.match(aliasRegex);
          if (tableMatch) {
            const table = tableMatch[1];
            if (!missingColumns.has(table)) missingColumns.set(table, new Set());
            missingColumns.get(table)!.add(col);
          }
        }
      }
    }
  }
}

console.log('--- MISSING RELATIONS ---');
console.log(Array.from(missingRelations).join('\n'));

console.log('\n--- MISSING COLUMNS ---');
for (const [table, cols] of missingColumns.entries()) {
  console.log(`${table}: ${Array.from(cols).join(', ')}`);
}
