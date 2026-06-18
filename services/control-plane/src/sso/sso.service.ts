// SSO / SAML / OIDC configuration management.
//
// This service owns the *configuration* side of enterprise SSO: CRUD for
// sso_configs rows, domain-hint lookup (for the "which IdP should handle
// this email?" login-router decision), and enforce/unenforce transitions.
//
// The actual Passport SAML and OIDC strategies live in auth/auth.module.ts
// and are dynamically parameterised from this service at strategy-initialise
// time. We avoid re-booting the Passport middleware on config change by
// making the strategies delegate credential resolution to this service on
// every request — each strategy reads the latest row rather than caching
// the config at startup.
//
// Security notes:
//   • client_secret is encrypted with the tenant's DEK (envelope
//     encryption, KEK in Vault / AWS KMS). We never return it via the
//     REST API — only a redacted "••••••••" indicator.
//   • Enforcing SSO (enforced_at set) blocks password-based login at the
//     auth guard layer. We require the tenant to have at least one ACTIVE
//     config before they can enforce, to prevent lock-out.
//   • Domain hints are indexed; the login router does a single lookup per
//     authentication attempt: SELECT * FROM sso_configs WHERE domain_hint
//     = $1 AND status = 'ACTIVE' LIMIT 1.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { SecretsService } from '../secrets/secrets.service.js';

export type SsoProtocol = 'SAML' | 'OIDC';
export type SsoStatus = 'ACTIVE' | 'TESTING' | 'DISABLED';

export interface SsoConfig {
  id: string;
  tenantId: string;
  name: string;
  protocol: SsoProtocol;
  status: SsoStatus;
  defaultConfig: boolean;
  // SAML
  idpMetadataUrl: string | null;
  spEntityId: string | null;
  assertionConsumerUrl: string | null;
  attributeMap: Record<string, string>;
  // OIDC
  issuerUrl: string | null;
  clientId: string | null;
  hasClientSecret: boolean;
  scopes: string[];
  // General
  jitProvisioning: boolean;
  jitDefaultRole: string;
  domainHint: string | null;
  enforced: boolean;
  enforcedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

@Injectable()
export class SsoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
  ) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string): Promise<SsoConfig[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM sso_configs WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toConfig);
  }

  async get(tenantId: string, id: string): Promise<SsoConfig> {
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM sso_configs WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
    if (!rows.length) throw new NotFoundException('SSO config not found');
    return toConfig(rows[0]);
  }

  async create(input: {
    tenantId: string;
    name: string;
    protocol: SsoProtocol;
    // SAML
    idpMetadataUrl?: string;
    idpMetadataXml?: string;
    assertionConsumerUrl?: string;
    attributeMap?: Record<string, string>;
    // OIDC
    issuerUrl?: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
    // General
    jitProvisioning?: boolean;
    jitDefaultRole?: string;
    domainHint?: string;
    createdBy: string;
  }): Promise<SsoConfig> {
    this.validate(input);
    const id = crypto.randomUUID();
    const secretEnc = input.clientSecret
      ? await ssoEncryptSecret(this.secrets, input.tenantId, input.clientSecret)
      : null;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sso_configs
        (id, tenant_id, name, protocol, idp_metadata_url, idp_metadata_xml,
         assertion_consumer_url, attribute_map, issuer_url, client_id,
         client_secret_enc, scopes, jit_provisioning, jit_default_role,
         domain_hint, created_by)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,
               $12::text[],$13,$14,$15,$16::uuid)`,
      id, input.tenantId, input.name, input.protocol,
      input.idpMetadataUrl ?? null, input.idpMetadataXml ?? null,
      input.assertionConsumerUrl ?? null,
      JSON.stringify(input.attributeMap ?? {}),
      input.issuerUrl ?? null, input.clientId ?? null, secretEnc,
      input.scopes ?? ['openid', 'email', 'profile'],
      input.jitProvisioning ?? true,
      input.jitDefaultRole ?? 'VIEWER',
      input.domainHint ?? null,
      input.createdBy,
    );
    return this.get(input.tenantId, id);
  }

  async update(input: {
    tenantId: string;
    id: string;
    name?: string;
    status?: SsoStatus;
    idpMetadataUrl?: string;
    idpMetadataXml?: string;
    attributeMap?: Record<string, string>;
    issuerUrl?: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
    jitProvisioning?: boolean;
    jitDefaultRole?: string;
    domainHint?: string;
  }): Promise<SsoConfig> {
    const current = await this.get(input.tenantId, input.id);
    
    // Convert undefined to null for COALESCE. If a value is provided, it replaces the column.
    // Note: This prevents explicitly setting fields to NULL via the update API,
    // which matches the previous dynamic builder behavior (since input fields don't allow null).
    const secretEnc = input.clientSecret !== undefined
      ? await ssoEncryptSecret(this.secrets, input.tenantId, input.clientSecret)
      : null;
    
    await this.prisma.$executeRawUnsafe(
      `UPDATE sso_configs SET
         updated_at = now(),
         name = COALESCE($3, name),
         status = COALESCE($4, status),
         idp_metadata_url = COALESCE($5, idp_metadata_url),
         idp_metadata_xml = COALESCE($6, idp_metadata_xml),
         attribute_map = COALESCE($7::jsonb, attribute_map),
         issuer_url = COALESCE($8, issuer_url),
         client_id = COALESCE($9, client_id),
         client_secret_enc = COALESCE($10, client_secret_enc),
         scopes = COALESCE($11::text[], scopes),
         jit_provisioning = COALESCE($12::boolean, jit_provisioning),
         jit_default_role = COALESCE($13, jit_default_role),
         domain_hint = COALESCE($14, domain_hint)
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
       input.id, input.tenantId,
       input.name ?? null,
       input.status ?? null,
       input.idpMetadataUrl ?? null,
       input.idpMetadataXml ?? null,
       input.attributeMap ? JSON.stringify(input.attributeMap) : null,
       input.issuerUrl ?? null,
       input.clientId ?? null,
       secretEnc ?? null,
       input.scopes ?? null,
       input.jitProvisioning ?? null,
       input.jitDefaultRole ?? null,
       input.domainHint ?? null,
    );
    void current; // suppress unused warning — current was fetched to confirm existence
    return this.get(input.tenantId, input.id);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    const cfg = await this.get(tenantId, id);
    if (cfg.enforced) {
      throw new BadRequestException(
        'cannot delete an enforced SSO config — unenforce first',
      );
    }
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM sso_configs WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  // ---------- Enforcement -------------------------------------------------

  async enforce(tenantId: string, id: string, actorId: string): Promise<void> {
    const cfg = await this.get(tenantId, id);
    if (cfg.status !== 'ACTIVE') {
      throw new BadRequestException('config must be ACTIVE before enforcing SSO');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE sso_configs
       SET enforced_at = now(), enforced_by = $3::uuid, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId, actorId,
    );
    // Also stamp the tenant row so the auth guard can do a fast EXISTS check
    // without joining sso_configs on every request.
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenants SET metadata_json = jsonb_set(
         COALESCE(metadata_json, '{}'), '{ssoEnforced}', 'true')
       WHERE id = $1::uuid`,
      tenantId,
    );
  }

  async unenforce(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE sso_configs
       SET enforced_at = NULL, enforced_by = NULL, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
    // Clear the fast-path flag only if no other config is still enforced.
    const remaining = await this.prisma.$queryRawUnsafe<{ cnt: bigint }[]>(
      `SELECT COUNT(*)::bigint AS cnt FROM sso_configs
       WHERE tenant_id = $1::uuid AND enforced_at IS NOT NULL`,
      tenantId,
    );
    if (Number(remaining[0]?.cnt ?? 0) === 0) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE tenants SET metadata_json = jsonb_set(
           COALESCE(metadata_json, '{}'), '{ssoEnforced}', 'false')
         WHERE id = $1::uuid`,
        tenantId,
      );
    }
  }

  // ---------- Login-router helper -----------------------------------------

  // Called by the auth guard on every login attempt. Returns the first
  // ACTIVE config whose domain_hint matches the email domain.
  async findByDomain(emailDomain: string): Promise<SsoConfig | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawConfig[]>(
      `SELECT * FROM sso_configs
       WHERE domain_hint = $1 AND status = 'ACTIVE'
       ORDER BY default_config DESC, created_at ASC
       LIMIT 1`,
      emailDomain,
    );
    return rows.length ? toConfig(rows[0]) : null;
  }

  // Returns the raw (decrypted) client secret for use by the OIDC strategy.
  // Never surfaced via the REST API.
  async getClientSecret(tenantId: string, id: string): Promise<string | null> {
    const rows = await this.prisma.$queryRawUnsafe<{ client_secret_enc: string | null }[]>(
      `SELECT client_secret_enc FROM sso_configs WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
    const enc = rows[0]?.client_secret_enc;
    if (!enc) return null;
    return ssoDecryptSecret(this.secrets, tenantId, enc);
  }

  // ---------- Validation --------------------------------------------------

  private validate(input: { protocol: SsoProtocol; idpMetadataUrl?: string; idpMetadataXml?: string; issuerUrl?: string; clientId?: string }): void {
    if (input.protocol === 'SAML') {
      if (!input.idpMetadataUrl && !input.idpMetadataXml) {
        throw new BadRequestException('SAML config requires idpMetadataUrl or idpMetadataXml');
      }
    } else {
      if (!input.issuerUrl) throw new BadRequestException('OIDC config requires issuerUrl');
      if (!input.clientId) throw new BadRequestException('OIDC config requires clientId');
    }
  }
}

// ---------- Crypto helpers -----------------------------------------------

// Envelope-encrypt via SecretsService (per-tenant DEK, KEK in Vault/KMS).
// Serialises as JSON-base64 so it fits the existing TEXT column.
// Handles legacy v1:ivHex:tagHex:encHex rows by falling back to the old
// derive-key path so existing rows keep decrypting during migration.
async function ssoEncryptSecret(
  secrets: SecretsService,
  tenantId: string,
  plaintext: string,
): Promise<string> {
  const blob = await secrets.encryptForTenant(tenantId, plaintext);
  return JSON.stringify({
    v: 2,
    kid: blob.kid,
    iv: blob.iv.toString('base64'),
    cipher: blob.cipher.toString('base64'),
    authTag: blob.authTag.toString('base64'),
  });
}

async function ssoDecryptSecret(
  secrets: SecretsService,
  tenantId: string,
  stored: string,
): Promise<string> {
  // Legacy v1 rows use the old derive-key scheme and are migrated on next save.
  if (stored.startsWith('v1:')) {
    const [, ivHex, tagHex, encHex] = stored.split(':');
    const root = process.env.SSO_SECRET_ROOT_KEY ?? 'dev-sso-root-key-change-in-production!';
    const key = crypto.pbkdf2Sync(root, tenantId, 100_000, 32, 'sha256');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return decipher.update(Buffer.from(encHex, 'hex')).toString('utf8') + decipher.final('utf8');
  }
  const obj = JSON.parse(stored) as { v: number; kid: string; iv: string; cipher: string; authTag: string };
  const buf = await secrets.decryptForTenant(tenantId, {
    kid: obj.kid,
    iv: Buffer.from(obj.iv, 'base64'),
    cipher: Buffer.from(obj.cipher, 'base64'),
    authTag: Buffer.from(obj.authTag, 'base64'),
  });
  return buf.toString('utf8');
}

// ---------- Row mapper ---------------------------------------------------

interface RawConfig {
  id: string;
  tenant_id: string;
  name: string;
  protocol: SsoProtocol;
  status: SsoStatus;
  default_config: boolean;
  idp_metadata_url: string | null;
  sp_entity_id: string | null;
  assertion_consumer_url: string | null;
  attribute_map: Record<string, string>;
  issuer_url: string | null;
  client_id: string | null;
  client_secret_enc: string | null;
  scopes: string[];
  jit_provisioning: boolean;
  jit_default_role: string;
  domain_hint: string | null;
  enforced_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toConfig(r: RawConfig): SsoConfig {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    name: r.name,
    protocol: r.protocol,
    status: r.status,
    defaultConfig: r.default_config,
    idpMetadataUrl: r.idp_metadata_url,
    spEntityId: r.sp_entity_id,
    assertionConsumerUrl: r.assertion_consumer_url,
    attributeMap: r.attribute_map ?? {},
    issuerUrl: r.issuer_url,
    clientId: r.client_id,
    hasClientSecret: !!r.client_secret_enc,
    scopes: r.scopes ?? [],
    jitProvisioning: r.jit_provisioning,
    jitDefaultRole: r.jit_default_role,
    domainHint: r.domain_hint,
    enforced: !!r.enforced_at,
    enforcedAt: r.enforced_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
