-- SSO / SAML / OIDC configuration per tenant.
--
-- Enterprise tenants on Business + Enterprise tiers can enforce SSO so
-- every team member authenticates via their corporate IdP rather than
-- username+password. We support:
--
--   SAML 2.0  — Okta, Azure AD (Entra), PingFederate, ADFS, OneLogin,
--               JumpCloud. Tenant provides their IdP metadata XML (or URL).
--               We expose our SP metadata at /auth/saml/:tenantSlug/metadata.
--
--   OIDC      — any OIDC provider (Google Workspace, Cognito, Auth0,
--               Keycloak). Tenant provides issuer URL + client_id +
--               client_secret (encrypted with tenant DEK).
--
-- One tenant can have multiple configs (e.g., SAML for most users + OIDC
-- for a contractor pool) but only one per protocol per tenant is ACTIVE at
-- a time. The `default_config` flag picks which one Passport tries first.

CREATE TABLE IF NOT EXISTS sso_configs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    protocol        TEXT NOT NULL CHECK (protocol IN ('SAML','OIDC')),
    -- 'ACTIVE' | 'TESTING' | 'DISABLED'. TESTING = allows SSO login but
    -- doesn't enforce it (fallback to password still works).
    status          TEXT NOT NULL DEFAULT 'TESTING'
        CHECK (status IN ('ACTIVE','TESTING','DISABLED')),
    default_config  BOOLEAN NOT NULL DEFAULT FALSE,
    -- SAML fields
    idp_metadata_url    TEXT,
    idp_metadata_xml    TEXT,
    sp_entity_id        TEXT,
    assertion_consumer_url TEXT,
    -- Attribute mappings: IdP attribute name -> Com0 field.
    -- e.g. {"email":"http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"}
    attribute_map   JSONB,
    -- OIDC fields
    issuer_url      TEXT,
    client_id       TEXT,
    -- Encrypted with tenant DEK. Never returned to clients.
    client_secret_enc TEXT,
    scopes          TEXT[] DEFAULT ARRAY['openid','email','profile'],
    -- JIT provisioning: auto-create TenantMember on first SSO login.
    jit_provisioning    BOOLEAN NOT NULL DEFAULT TRUE,
    -- Default role assigned to JIT-provisioned members.
    jit_default_role    TEXT NOT NULL DEFAULT 'VIEWER',
    -- Domain hint: SSO kicks in when the login email matches this domain.
    domain_hint     TEXT,
    -- When non-null, SSO is enforced — password login is rejected.
    enforced_at     TIMESTAMPTZ,
    enforced_by     UUID,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS sso_configs_default_idx
    ON sso_configs (tenant_id) WHERE default_config = TRUE AND status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS sso_configs_tenant_idx
    ON sso_configs (tenant_id);
CREATE INDEX IF NOT EXISTS sso_configs_domain_idx
    ON sso_configs (domain_hint) WHERE domain_hint IS NOT NULL;
