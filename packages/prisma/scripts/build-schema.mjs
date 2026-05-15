// Concatenate every modules/*.prisma into a single schema.prisma.
// Mirrors meet-admin's modular Prisma pattern.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MODULES_DIR = join(ROOT, 'modules');
const HEADER_FILE = join(MODULES_DIR, '_header.prisma');
const OUT = join(ROOT, 'schema.prisma');

const modules = readdirSync(MODULES_DIR)
  .filter((f) => f.endsWith('.prisma') && f !== '_header.prisma')
  .sort();

const parts = [
  '// AUTO-GENERATED — do not edit. Source of truth: packages/prisma/modules/*.prisma',
  '// Regenerate with `pnpm prisma:build`.',
  '',
  readFileSync(HEADER_FILE, 'utf8'),
  ...modules.map((m) => `// ─── ${m} ───\n${readFileSync(join(MODULES_DIR, m), 'utf8')}`),
];

writeFileSync(OUT, parts.join('\n\n'));
console.log(`✓ Wrote ${OUT} (${modules.length} modules)`);
