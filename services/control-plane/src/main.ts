// Telemetry must initialize before any other import that could be instrumented.
import './observability/otel.js';

import { NestFactory } from '@nestjs/core';
import { ValidationPipe, VersioningType, VERSION_NEUTRAL } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { WinstonModule } from 'nest-winston';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { AppModule } from './app.module.js';
import { buildLogger } from './observability/logger.js';

import { AuthGuard } from '@nestjs/passport';
import { ExecutionContext } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

// @nestjs/passport's default AuthGuard('jwt') mixin does not extract the `req` object
// for GraphQL contexts natively, which results in `undefined` being passed to passport,
// crashing it with "Cannot read properties of undefined (reading 'logIn')".
// It also doesn't inherit `session: false` correctly in older versions. We fix both globally:
const JwtGuardClass = AuthGuard('jwt');
const originalGetRequest = JwtGuardClass.prototype.getRequest;

JwtGuardClass.prototype.getRequest = function(context: ExecutionContext) {
  if ((context.getType() as string) === 'graphql') {
    const ctx = GqlExecutionContext.create(context);
    return ctx.getContext().req;
  }
  return originalGetRequest.call(this, context);
};

JwtGuardClass.prototype.getAuthenticateOptions = function() {
  return { session: false };
};

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    logger: WinstonModule.createLogger({ instance: buildLogger() }),
    bufferLogs: true,
    // Stripe + Meta webhook verification needs the raw bytes the server
    // received — the parsed JSON has different whitespace and fails HMAC.
    rawBody: true,
    bodyParser: true,
  });

  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cookieParser());
  app.enableCors({
    origin: (origin, cb) => cb(null, true),
    credentials: true,
  });
  app.enableVersioning({
    type: VersioningType.URI,
    defaultVersion: [VERSION_NEUTRAL, '1']
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const swagger = new DocumentBuilder()
    .setTitle('Com0 API')
    .setDescription('Universal Enterprise Communication Platform — REST API')
    .setVersion('0.1.0')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'jwt')
    .addApiKey({ type: 'apiKey', name: 'Authorization', in: 'header' }, 'apikey')
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swagger));

  const port = Number(process.env.API_PORT ?? 3000);
  await app.listen(port);
  // biome-ignore lint/suspicious/noConsoleLog: bootstrap log goes to stdout regardless of logger config
  console.log(`[com0:control-plane] listening on :${port}`);
}

void bootstrap();
