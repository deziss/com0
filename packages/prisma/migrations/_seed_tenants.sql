-- Tenants (organizations): the top-level root of the multi-tenant
-- hierarchy. Every project, channel, member, and message is ultimately
-- scoped under one tenant. The plan field gates feature availability;
-- compliance flags (hipaa_enabled, pci_scope) unlock isolation paths.

CREATE TABLE tenants (
  id                    UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  VARCHAR(200)  NOT NULL,
  slug                  VARCHAR(63)   NOT NULL UNIQUE,
  status                VARCHAR(12)   NOT NULL DEFAULT 'ACTIVE'
                                      CHECK (status IN ('ACTIVE','SUSPENDED','DELETED')),
  region                VARCHAR(20)   NOT NULL DEFAULT 'us-east-1',
  plan                  VARCHAR(20)   NOT NULL DEFAULT 'FREE'
                                      CHECK (plan IN
                                        ('FREE','STARTER','GROWTH','BUSINESS','ENTERPRISE')),
  hipaa_enabled         BOOLEAN       NOT NULL DEFAULT FALSE,
  pci_scope             BOOLEAN       NOT NULL DEFAULT FALSE,
  data_residency        VARCHAR(8)    NOT NULL DEFAULT 'us'
                                      CHECK (data_residency IN ('us','eu','in','ap')),
  -- Billing customer IDs; Stripe for global, Razorpay for India.
  stripe_customer_id    VARCHAR(60),
  razorpay_customer_id  VARCHAR(60),
  -- Max projects allowed at this plan; NULL = unlimited.
  max_projects          INT,
  metadata_json         JSONB,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ
);

CREATE INDEX ON tenants (status)   WHERE deleted_at IS NULL;
CREATE INDEX ON tenants (slug)     WHERE deleted_at IS NULL;
CREATE INDEX ON tenants (region)   WHERE deleted_at IS NULL;
-- Billing look-up
CREATE INDEX ON tenants (stripe_customer_id)   WHERE stripe_customer_id   IS NOT NULL;
CREATE INDEX ON tenants (razorpay_customer_id) WHERE razorpay_customer_id IS NOT NULL;
