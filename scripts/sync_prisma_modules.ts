import * as fs from 'fs';
import * as path from 'path';

const PRISMA_DIR = path.join(__dirname, '../packages/prisma');
const MODULES_DIR = path.join(PRISMA_DIR, 'modules');
const SCHEMA_FILE = path.join(PRISMA_DIR, 'schema.prisma');
const LEGACY_FILE = path.join(MODULES_DIR, '99_legacy.prisma');

function parseModels(schemaContent: string) {
  const models = new Map<string, string>();
  const enums = new Map<string, string>();
  
  const blocks = schemaContent.split(/\n(?=(?:model|enum)\s+[A-Za-z0-9_]+\s+{)/);
  for (const block of blocks) {
    const modelMatch = block.match(/^model\s+([A-Za-z0-9_]+)\s+{/);
    if (modelMatch) {
      models.set(modelMatch[1], block.trim());
    }
    const enumMatch = block.match(/^enum\s+([A-Za-z0-9_]+)\s+{/);
    if (enumMatch) {
      enums.set(enumMatch[1], block.trim());
    }
  }
  return { models, enums };
}

function syncModules() {
  const schemaContent = fs.readFileSync(SCHEMA_FILE, 'utf8');
  const { models, enums } = parseModels(schemaContent);

  const existingModels = new Set<string>();
  const existingEnums = new Set<string>();

  const moduleFiles = fs.readdirSync(MODULES_DIR).filter(f => f.endsWith('.prisma'));

  for (const file of moduleFiles) {
    const filePath = path.join(MODULES_DIR, file);
    let content = fs.readFileSync(filePath, 'utf8');
    
    let changed = false;
    
    // Replace models
    for (const [name, block] of models.entries()) {
      const regex = new RegExp(`^model\\s+${name}\\s+{([\\s\\S]*?)^}`, 'm');
      if (regex.test(content)) {
        content = content.replace(regex, block);
        existingModels.add(name);
        changed = true;
      }
    }

    // Replace enums
    for (const [name, block] of enums.entries()) {
      const regex = new RegExp(`^enum\\s+${name}\\s+{([\\s\\S]*?)^}`, 'm');
      if (regex.test(content)) {
        content = content.replace(regex, block);
        existingEnums.add(name);
        changed = true;
      }
    }

    if (changed) {
      fs.writeFileSync(filePath, content, 'utf8');
      console.log(`Updated existing models in ${file}`);
    }
  }

  // Create legacy file with new models
  const newModels = Array.from(models.entries()).filter(([name]) => !existingModels.has(name));
  const newEnums = Array.from(enums.entries()).filter(([name]) => !existingEnums.has(name));

  if (newModels.length > 0 || newEnums.length > 0) {
    let legacyContent = '';
    if (fs.existsSync(LEGACY_FILE)) {
      legacyContent = fs.readFileSync(LEGACY_FILE, 'utf8') + '\n\n';
    }

    for (const [name, block] of newEnums) {
      if (!legacyContent.includes(`enum ${name} {`)) {
        legacyContent += block + '\n\n';
      }
    }

    for (const [name, block] of newModels) {
      if (!legacyContent.includes(`model ${name} {`)) {
        legacyContent += block + '\n\n';
      }
    }

    fs.writeFileSync(LEGACY_FILE, legacyContent.trim() + '\n', 'utf8');
    console.log(`Added ${newModels.length} missing models to 99_legacy.prisma`);
  }

  console.log('Successfully synced schema.prisma back to modules/*.prisma!');
}

syncModules();
