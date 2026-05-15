// Code generation orchestrator.
//
// Reads tools/openapi-generator/openapi.json (produced by `pnpm openapi:emit`
// in the control plane) and runs openapi-generator-cli for each language we
// don't hand-maintain.
//
// Hand-written SDKs (Node, Python, Go) are NOT regenerated — they have
// idiomatic surfaces with retry logic, idempotency-key plumbing, and
// streaming helpers we don't want a generator stomping on. They consume the
// same OpenAPI doc only as a contract reference for tests.
//
// Pre-req: `npx @openapitools/openapi-generator-cli version-manager set 7.10.0`
// the first time, or let the CLI auto-download.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');
const SPEC = join(__dirname, 'openapi.json');

if (!existsSync(SPEC)) {
  console.error(
    `[codegen] missing ${SPEC}\n          run \`pnpm openapi:emit\` from the control plane first.`,
  );
  process.exit(1);
}

const targets = [
  {
    lang: 'java',
    out: join(ROOT, 'sdks/java/generated'),
    extra: [
      '--additional-properties=library=okhttp-gson,artifactId=com0-java,groupId=dev.com0,artifactVersion=0.1.0,hideGenerationTimestamp=true,useTags=true',
    ],
  },
  {
    lang: 'csharp',
    out: join(ROOT, 'sdks/dotnet/generated'),
    extra: [
      '--additional-properties=packageName=Com0.Sdk,packageVersion=0.1.0,targetFramework=net8.0,useDateTimeOffset=true,nullableReferenceTypes=true,hideGenerationTimestamp=true',
    ],
  },
  {
    lang: 'php',
    out: join(ROOT, 'sdks/php/generated'),
    extra: [
      '--additional-properties=invokerPackage=Com0\\Sdk,packageName=com0/sdk,composerVendorName=com0,composerProjectName=sdk,artifactVersion=0.1.0,hideGenerationTimestamp=true',
    ],
  },
  {
    lang: 'ruby',
    out: join(ROOT, 'sdks/ruby/generated'),
    extra: [
      '--additional-properties=gemName=com0,moduleName=Com0,gemVersion=0.1.0,hideGenerationTimestamp=true',
    ],
  },
];

let failed = 0;
for (const t of targets) {
  console.log(`[codegen] ${t.lang} -> ${t.out}`);
  if (existsSync(t.out)) rmSync(t.out, { recursive: true, force: true });
  mkdirSync(t.out, { recursive: true });
  const args = [
    '@openapitools/openapi-generator-cli',
    'generate',
    '-i', SPEC,
    '-g', t.lang,
    '-o', t.out,
    ...t.extra,
  ];
  const res = spawnSync('npx', args, { stdio: 'inherit', cwd: ROOT });
  if (res.status !== 0) {
    console.error(`[codegen] FAILED ${t.lang} (exit ${res.status})`);
    failed++;
  }
}

if (failed > 0) {
  console.error(`[codegen] ${failed} target(s) failed`);
  process.exit(1);
}

console.log(
  `\n[codegen] done. Hand-written SDKs (sdks/node, sdks/python, sdks/go) are NOT touched.`,
);
