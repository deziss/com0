-- Plans seed.
--
-- Idempotent — safe to re-run during local resets. Real Stripe product/price
-- ids are filled in by the billing-aggregator on first sync (it calls
-- products.list / prices.list and stamps the matching ids). For local dev we
-- leave them NULL.
--
-- Quotas live in `included_quotas_json` rather than typed columns so the
-- shape can evolve faster than migrations during early product iteration.

INSERT INTO plans (id, slug, name, tier, description, price_micros_usd, interval, features_json, included_quotas_json, active)
VALUES
  (
    gen_random_uuid(),
    'free',
    'Free',
    'FREE',
    'For personal projects and getting started.',
    0,
    'MONTHLY',
    '{
      "rbac": false,
      "ssoSaml": false,
      "auditLog": false,
      "support": "community",
      "aiAgentRunsPerDay": 50,
      "rateLimitRps": 5
    }'::jsonb,
    '{
      "projects": 1,
      "smsPerMonth": 100,
      "emailPerMonth": 1000,
      "whatsappPerMonth": 0,
      "voiceMinutesPerMonth": 0,
      "pushPerMonth": 1000,
      "aiTokensPerMonth": 50000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'starter',
    'Starter',
    'STARTER',
    'Small teams. Real volume, no SSO yet.',
    49000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": false,
      "auditLog": false,
      "support": "email",
      "aiAgentRunsPerDay": 1000,
      "rateLimitRps": 50
    }'::jsonb,
    '{
      "projects": 3,
      "smsPerMonth": 5000,
      "emailPerMonth": 50000,
      "whatsappPerMonth": 1000,
      "voiceMinutesPerMonth": 100,
      "pushPerMonth": 100000,
      "aiTokensPerMonth": 1000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'growth',
    'Growth',
    'GROWTH',
    'Production scale. AI agents, webhooks, RBAC.',
    299000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": false,
      "auditLog": true,
      "support": "priority",
      "aiAgentRunsPerDay": 10000,
      "rateLimitRps": 200,
      "webhooksMax": 50,
      "abTesting": true
    }'::jsonb,
    '{
      "projects": 10,
      "smsPerMonth": 50000,
      "emailPerMonth": 500000,
      "whatsappPerMonth": 25000,
      "voiceMinutesPerMonth": 2000,
      "pushPerMonth": 1000000,
      "aiTokensPerMonth": 10000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'business',
    'Business',
    'BUSINESS',
    'SSO, multi-region, audit. Production-critical workloads.',
    999000000,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": true,
      "auditLog": true,
      "multiRegion": true,
      "byok": true,
      "support": "24x7",
      "aiAgentRunsPerDay": 100000,
      "rateLimitRps": 1000
    }'::jsonb,
    '{
      "projects": 50,
      "smsPerMonth": 500000,
      "emailPerMonth": 5000000,
      "whatsappPerMonth": 250000,
      "voiceMinutesPerMonth": 20000,
      "pushPerMonth": 10000000,
      "aiTokensPerMonth": 100000000
    }'::jsonb,
    TRUE
  ),
  (
    gen_random_uuid(),
    'enterprise',
    'Enterprise',
    'ENTERPRISE',
    'Custom contracts, dedicated infra, HIPAA/PCI/FedRAMP.',
    0,
    'MONTHLY',
    '{
      "rbac": true,
      "ssoSaml": true,
      "auditLog": true,
      "multiRegion": true,
      "byok": true,
      "hipaa": true,
      "pci": true,
      "fedramp": true,
      "dedicatedInfra": true,
      "support": "named-csm",
      "aiAgentRunsPerDay": -1,
      "rateLimitRps": -1
    }'::jsonb,
    '{
      "projects": -1,
      "smsPerMonth": -1,
      "emailPerMonth": -1,
      "whatsappPerMonth": -1,
      "voiceMinutesPerMonth": -1,
      "pushPerMonth": -1,
      "aiTokensPerMonth": -1
    }'::jsonb,
    TRUE
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  tier = EXCLUDED.tier,
  description = EXCLUDED.description,
  price_micros_usd = EXCLUDED.price_micros_usd,
  features_json = EXCLUDED.features_json,
  included_quotas_json = EXCLUDED.included_quotas_json,
  active = EXCLUDED.active,
  updated_at = NOW();
