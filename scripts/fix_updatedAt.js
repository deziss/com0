const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '../packages/prisma/modules');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.prisma'));

let changedFiles = 0;

for (const file of files) {
  const filePath = path.join(dir, file);
  let content = fs.readFileSync(filePath, 'utf-8');
  const origContent = content;
  
  // Replace `updatedAt DateTime @updatedAt @map("updated_at")` 
  // or `updatedAt DateTime @updatedAt` with `@default(now())` added
  content = content.replace(/updatedAt\s+DateTime\s+@updatedAt(\s+@map\("updated_at"\))?/g, 'updatedAt DateTime @default(now()) @updatedAt$1');
  
  if (content !== origContent) {
    fs.writeFileSync(filePath, content, 'utf-8');
    changedFiles++;
    console.log(`Added @default(now()) to updatedAt in ${file}`);
  }
}

console.log(`\nUpdated ${changedFiles} files. You can now rebuild the prisma client and docker images.`);
