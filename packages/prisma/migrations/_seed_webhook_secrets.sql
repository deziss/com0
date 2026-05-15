-- Webhook signing-secret rotation.
--
-- The standard pattern: a webhook normally has *one* secret. Rotation
-- introduces a brief window where it has *two* — the old secret stays
-- active for `overlapSeconds` so customer endpoints can switch to the
-- new key without a momentary outage.
--
-- We model this as an extra table (rather than columns on `webhooks`)
-- so deliveries can sign with all currently-active secrets and the
-- receiver can accept either. After the overlap, the old secret is
-- soft-deleted; we keep it in this table for the audit window.

CREATE TABLE IF NOT EXISTS webhook_signing_secrets (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    webhook_id      UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    secret          TEXT NOT NULL,
    label           TEXT,                            -- "primary", "rotated 2026-04-01", etc.
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
                    CHECK (status IN ('ACTIVE','ROTATING','REVOKED')),
    activated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ,                     -- non-null when status = ROTATING
    revoked_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS webhook_signing_secrets_webhook_idx
    ON webhook_signing_secrets (webhook_id, status);
CREATE INDEX IF NOT EXISTS webhook_signing_secrets_expiring_idx
    ON webhook_signing_secrets (expires_at)
    WHERE status = 'ROTATING';
