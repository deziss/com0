-- Bring-your-own-key (BYOK) LLM credentials.
--
-- Tenants on Business+ plans plug in their own OpenAI / Anthropic /
-- Google / etc. API keys. We store the secret envelope-encrypted with
-- a master Fernet key (BYOK_MASTER_KEY env) and never log the cleartext.
-- The control plane reveals the secret exactly once at creation
-- (Stripe-style) — after that, only the last4 + fingerprint are visible
-- in the dashboard.

CREATE TABLE IF NOT EXISTS tenant_llm_credentials (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID         NOT NULL,
  provider          VARCHAR(40)  NOT NULL,            -- anthropic, openai, google, mistral, azure
  label             VARCHAR(120) NOT NULL,            -- operator-friendly name
  encrypted_secret  BYTEA        NOT NULL,            -- Fernet ciphertext of API key
  key_fingerprint   CHAR(16)     NOT NULL,            -- sha256(key)[:16], for audit
  key_last4         CHAR(4)      NOT NULL,            -- last 4 chars of secret, for UI
  endpoint          TEXT,                              -- override base URL (Azure / Bedrock / self-host)
  enabled           BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by        UUID,                              -- TenantMember.id
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  rotated_at        TIMESTAMPTZ,
  last_used_at      TIMESTAMPTZ,
  deleted_at        TIMESTAMPTZ
);

-- One enabled credential per (tenant, provider). Customers who want to
-- A/B between two keys must disable one first; this keeps the routing
-- semantics unambiguous.
CREATE UNIQUE INDEX IF NOT EXISTS ix_tenant_llm_creds_active
  ON tenant_llm_credentials (tenant_id, provider)
  WHERE enabled = TRUE AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS ix_tenant_llm_creds_tenant
  ON tenant_llm_credentials (tenant_id, provider)
  WHERE deleted_at IS NULL;
