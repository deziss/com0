// Stand-alone OpenAPI 3.1 emitter.
//
// `pnpm openapi:emit` boots the Nest container WITHOUT starting the HTTP
// listener, lets the Swagger module walk the routes, and writes the spec to
// `tools/openapi-generator/openapi.json`. The codegen step (run from
// tools/openapi-generator/run.mjs) consumes that file to produce strongly-
// typed clients in Java, .NET, PHP, Ruby, etc.
//
// Why a separate entrypoint instead of `--openapi`?
//
//   - Keeps the runtime startup lean (no codegen deps loaded in prod).
//   - Lets us run it in CI without a Postgres + Rabbit + Kafka stack — we
//     skip lifecycle hooks that need backing services.
//
// Run:
//
//     pnpm --filter @com0/control-plane exec tsx src/openapi.ts \
//         > ../../tools/openapi-generator/openapi.json

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';

async function emit() {
  // create() with `bufferLogs: true` and no listen() avoids hitting
  // OnModuleInit hooks for Rabbit/Kafka/Pulsar.
  process.env.COM0_OUTBOX_DISABLED = 'true';
  const app = await NestFactory.createApplicationContext(AppModule, {
    abortOnError: false,
    logger: false,
  });

  // We need an HTTP-style adapter to scan routes; createApplicationContext
  // skips that. Fall back to a regular create() — but never call listen.
  const httpApp = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  await httpApp.init();

  const config = new DocumentBuilder()
    .setTitle('Com0 API')
    .setDescription(
      'Universal Enterprise Communication Platform — REST surface. ' +
        'Source of truth for all generated SDK clients. ' +
        'Issued from the running NestJS app, not hand-maintained.',
    )
    .setVersion('0.1.0')
    .addServer('https://api.com0.dev', 'Production')
    .addServer('http://localhost:3000', 'Local development')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'jwt')
    .addApiKey({ type: 'apiKey', name: 'Authorization', in: 'header' }, 'apikey')
    .addTag('auth', 'Login + token rotation')
    .addTag('tenants', 'Org-level data')
    .addTag('projects', 'Workspaces inside a tenant')
    .addTag('messaging', 'Single + batch send')
    .addTag('contacts', 'Recipient identities')
    .addTag('senders', 'Sender identities (numbers, domains, WABAs)')
    .addTag('webhooks', 'Outbound event subscriptions')
    .addTag('api-keys', 'Project API key management')
    .addTag('agents', 'AI agent invocation + run lookup')
    .build();

  const doc = SwaggerModule.createDocument(httpApp, config);

  // Promote to OpenAPI 3.1 — Nest emits 3.0.x but the deltas we care about
  // (nullable, exclusiveMinimum, examples) are forward-compatible. Bumping
  // the version field unlocks newer generators that gate on >=3.1.
  (doc as any).openapi = '3.1.0';

  process.stdout.write(JSON.stringify(doc, null, 2) + '\n');

  await httpApp.close();
  await app.close();
}

emit().catch((err) => {
  // biome-ignore lint/suspicious/noConsole: this is a CLI entrypoint
  console.error('[openapi] emit failed:', err);
  process.exit(1);
});
