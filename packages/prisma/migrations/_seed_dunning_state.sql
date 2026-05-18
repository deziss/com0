-- Dunning state — one row per failed-charge → recovery pipeline.
--
-- The cron worker in services/scheduler reads ``next_attempt_at <= now()``,
-- attempts the provider charge, then calls ``DunningService.advance``
-- to move the stage forward (or mark recovered).

CREATE TABLE dunning_state (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID         NOT NULL,
  invoice_id        VARCHAR(120) NOT NULL,
  provider          VARCHAR(20)  NOT NULL,         -- stripe | razorpay
  amount_micros     BIGINT       NOT NULL,
  currency          VARCHAR(8)   NOT NULL,
  reason            TEXT,
  stage             VARCHAR(20)  NOT NULL DEFAULT 'pending'
                                 CHECK (stage IN
                                   ('pending','soft','firm','final','suspended','recovered')),
  attempt           INT          NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ  NOT NULL,
  last_attempt_at   TIMESTAMPTZ,
  recovered_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, invoice_id)
);

CREATE INDEX ix_dunning_due
  ON dunning_state (next_attempt_at)
  WHERE stage NOT IN ('recovered','suspended');

CREATE INDEX ix_dunning_tenant
  ON dunning_state (tenant_id, stage);
