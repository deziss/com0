const { execSync } = require('child_process');
try {
  const result = execSync('npx prisma validate --schema=packages/prisma/schema.prisma', { stdio: 'pipe' });
  console.log('VALIDATION SUCCESS:');
  console.log(result.toString());
} catch (e) {
  console.error('VALIDATION ERROR:');
  console.error(e.stdout ? e.stdout.toString() : '');
  console.error(e.stderr ? e.stderr.toString() : '');
  console.error(e.message);
}
