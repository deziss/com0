import fs from 'fs';
import path from 'path';

function toSnakeCase(str: string): string {
  return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
}

const dir = path.join(__dirname, '../packages/prisma/modules');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.prisma'));

// First, collect all Enums across all files
const enumNames = new Set<string>();
for (const file of files) {
  const content = fs.readFileSync(path.join(dir, file), 'utf8');
  const enumMatches = content.match(/^enum\s+([A-Za-z0-9_]+)\s+{/gm);
  if (enumMatches) {
    for (const match of enumMatches) {
      const enumName = match.replace(/^enum\s+/, '').replace(/\s+{$/, '');
      enumNames.add(enumName);
    }
  }
}

for (const file of files) {
  const filePath = path.join(dir, file);
  const content = fs.readFileSync(filePath, 'utf8');
  
  let inModel = false;
  const lines = content.split('\n');
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    
    if (line.match(/^model\s+/)) {
      inModel = true;
      continue;
    }
    
    if (inModel && line.match(/^}/)) {
      inModel = false;
      continue;
    }
    
    if (inModel) {
      // Match a field definition: "  fieldName Type ..."
      const match = line.match(/^(\s+)([a-zA-Z0-9_]+)(\s+)([a-zA-Z0-9_\[\]\?]+)(.*)$/);
      if (match) {
        const [, indent, fieldName, space, type, rest] = match;
        
        const baseType = type.replace('?', '').replace('[]', '');
        const isPrimitive = /^(String|Int|Float|Boolean|DateTime|Json|Decimal|Bytes|BigInt)$/.test(baseType);
        
        const isEnum = enumNames.has(baseType);
        
        // We only map primitive fields and enum fields.
        // We NEVER map relation fields because Prisma forbids @map on relations.
        const shouldMap = isPrimitive || isEnum;
        
        const snake = toSnakeCase(fieldName);
        if (fieldName !== snake && shouldMap) {
          if (!rest.includes('@map(') && !rest.includes('@relation(')) {
            lines[i] = `${indent}${fieldName}${space}${type}${rest} @map("${snake}")`.trimEnd();
          }
        }
      }
    }
  }

  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
}

