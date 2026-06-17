import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production', 'test']).default('development'),
  COM0_DEPLOY_MODE: z.enum(['saas', 'self-host']).default('saas'),
  COM0_REGION: z.string().default('local'),

  API_PORT: z.coerce.number().default(3000),
  API_BASE_URL: z.string().url().default('http://localhost:3000'),
  DASHBOARD_URL: z.string().url().default('http://localhost:3001'),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  RABBITMQ_URL: z.string().url(),
  KAFKA_BROKERS: z.string().optional(),
  PULSAR_BROKER_URL: z.string().default('pulsar://localhost:6650'),
  CLICKHOUSE_URL: z.string().url().default('http://localhost:8123'),

  JWT_SECRET: z.string().min(32),
  JWT_ISSUER: z.string().default('https://com0.local'),
  JWT_ACCESS_TTL: z.coerce.number().default(900),
  JWT_REFRESH_TTL: z.coerce.number().default(2_592_000),
  COOKIE_DOMAIN: z.string().default('localhost'),
  COOKIE_SECURE: z.coerce.boolean().default(false),

  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_BUCKET_MEDIA: z.string().default('com0-media'),

  KMS_PROVIDER: z.enum(['local', 'aws', 'gcp', 'vault']).default('local'),
  KMS_KEY_ID: z.string().default('local-dev-key'),
  ENCRYPTION_KEY: z.string().min(32),

  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),

  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().default('http://localhost:4317'),
  OTEL_SERVICE_NAME: z.string().default('com0-control-plane'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('debug'),

  AI_PLANE_URL: z.string().url().default('http://localhost:5000'),
  REALTIME_URL: z.string().url().default('http://localhost:4000'),

  FEATURE_AI_AGENTS: z.coerce.boolean().default(true),
  FEATURE_VOICE: z.coerce.boolean().default(true),
  FEATURE_HIPAA_MODE: z.coerce.boolean().default(false),

  // JSON map of region → API base URL, e.g.:
  // '{"us-east-1":"https://us.api.com0.dev","eu-west-1":"https://eu.api.com0.dev"}'
  // Used by RegionRoutingMiddleware to redirect mis-routed write requests.
  COM0_REGION_ENDPOINTS: z.string().optional(),

  // Shared HMAC secret between control-plane and the SFU pod. Control-plane
  // mints short-lived JWTs; SFU validates them on Socket.IO join.
  // Must match SFU_JWT_SECRET env var on the SFU container.
  SFU_JWT_SECRET: z.string().default('dev-sfu-secret'),

  // SFU HTTP base URL — used to proxy TURN credential requests from clients.
  SFU_URL: z.string().url().default('http://localhost:8088'),

  GOOGLE_OAUTH_CLIENT_ID: z.string().optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional(),
  MICROSOFT_OAUTH_CLIENT_ID: z.string().optional(),
  MICROSOFT_OAUTH_CLIENT_SECRET: z.string().optional(),
  KEYCLOAK_OAUTH_REALM_URL: z.string().url().optional(),
  KEYCLOAK_OAUTH_REALM_INTERNAL_URL: z.string().url().optional(),
  KEYCLOAK_OAUTH_CLIENT_ID: z.string().optional(),
  KEYCLOAK_OAUTH_CLIENT_SECRET: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    // Fail-fast on misconfiguration.
    console.error('[env] invalid configuration:', parsed.error.flatten().fieldErrors);
    process.exit(1);
  }
  return parsed.data;
}
