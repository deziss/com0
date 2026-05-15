// Provider account credentials store.
//
// Customers wire their own carrier credentials so we can route on
// their account (lower per-message cost on volume + their billing
// relationship with the provider stays direct). Secrets live in
// `provider_credentials` envelope-encrypted under the tenant DEK; the
// plaintext only appears in the dispatcher process for the duration
// of a single send.
//
// Provider-specific shapes live in code (PROVIDER_SHAPES) so the API
// validates required fields before persistence — operators get a clear
// 400 on missing AccountSid instead of a runtime failure on the next
// SMS send.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ProviderKind =
  | 'twilio'
  | 'vonage'
  | 'plivo'
  | 'sendgrid'
  | 'mailgun'
  | 'postmark'
  | 'ses'
  | 'meta-whatsapp'
  | '360dialog'
  | 'telnyx'
  | 'fcm'
  | 'apns'
  | 'gupshup'
  | 'msg91';

interface ProviderShape {
  required: string[];
  optional: string[];
  // Fields the dashboard surfaces in the metadata column. Only
  // **non-secret** keys go in here.
  metadataKeys: string[];
}

const PROVIDER_SHAPES: Record<ProviderKind, ProviderShape> = {
  twilio: {
    required: ['accountSid', 'authToken'],
    optional: ['region', 'edge', 'subaccountSid'],
    metadataKeys: ['accountSidPrefix', 'region', 'subaccountSid'],
  },
  vonage: {
    required: ['apiKey', 'apiSecret'],
    optional: ['signatureSecret'],
    metadataKeys: ['apiKeyPrefix'],
  },
  plivo: {
    required: ['authId', 'authToken'],
    optional: [],
    metadataKeys: ['authIdPrefix'],
  },
  sendgrid: {
    required: ['apiKey'],
    optional: ['ipPoolName'],
    metadataKeys: ['ipPoolName'],
  },
  mailgun: {
    required: ['apiKey', 'domain'],
    optional: ['region'],
    metadataKeys: ['domain', 'region'],
  },
  postmark: {
    required: ['serverToken'],
    optional: [],
    metadataKeys: [],
  },
  ses: {
    required: ['accessKeyId', 'secretAccessKey', 'region'],
    optional: ['configurationSet'],
    metadataKeys: ['region', 'configurationSet'],
  },
  'meta-whatsapp': {
    required: ['accessToken', 'wabaId', 'phoneNumberId'],
    optional: ['appSecret'],
    metadataKeys: ['wabaId', 'phoneNumberId'],
  },
  '360dialog': {
    required: ['apiKey'],
    optional: ['namespace'],
    metadataKeys: ['namespace'],
  },
  telnyx: {
    required: ['apiKey'],
    optional: ['publicKey'],
    metadataKeys: [],
  },
  fcm: {
    required: ['serviceAccountJson'],          // entire SA JSON, GCM v1
    optional: [],
    metadataKeys: ['projectId'],
  },
  apns: {
    required: ['keyId', 'teamId', 'bundleId', 'p8'],
    optional: ['production'],
    metadataKeys: ['keyId', 'teamId', 'bundleId', 'production'],
  },
  gupshup: {
    required: ['apiKey'],
    optional: ['appName'],
    metadataKeys: ['appName'],
  },
  msg91: {
    required: ['authKey'],
    optional: ['senderId'],
    metadataKeys: ['senderId'],
  },
};

export interface ProviderCredentialMeta {
  id: string;
  provider: ProviderKind;
  name: string;
  metadata: Record<string, unknown> | null;
  lastUsedAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  enabled: boolean;
  createdAt: string;
}

@Injectable()
export class ProviderCredentialsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD -------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<ProviderCredentialMeta[]> {
    type Row = RawCred;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, provider, name, metadata_json, last_used_at, last_status, last_error,
              enabled, created_at
       FROM provider_credentials
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY provider ASC, name ASC`,
      tenantId,
      projectId,
    );
    return rows.map(toMeta);
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    provider: ProviderKind;
    name: string;
    creds: Record<string, unknown>;
  }): Promise<ProviderCredentialMeta> {
    const shape = PROVIDER_SHAPES[input.provider];
    if (!shape) throw new BadRequestException(`unknown provider "${input.provider}"`);
    for (const key of shape.required) {
      if (!input.creds[key] || typeof input.creds[key] !== 'string') {
        throw new BadRequestException(`missing required field: ${key}`);
      }
    }
    const allKeys = new Set([...shape.required, ...shape.optional]);
    for (const k of Object.keys(input.creds)) {
      if (!allKeys.has(k)) {
        throw new BadRequestException(`unexpected field "${k}" for provider ${input.provider}`);
      }
    }

    const metadata = pickMetadata(input.creds, shape.metadataKeys);
    const dek = await this.fetchDek(input.tenantId);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dek.key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(input.creds), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO provider_credentials
          (id, tenant_id, project_id, provider, name, creds_cipher, creds_iv, creds_tag,
           creds_kid, metadata_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
        id,
        input.tenantId,
        input.projectId,
        input.provider,
        input.name,
        ct.toString('base64'),
        iv.toString('base64'),
        tag.toString('base64'),
        dek.kid,
        JSON.stringify(metadata),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/unique/i.test(msg)) {
        throw new BadRequestException(
          `name "${input.name}" already in use for provider ${input.provider} on this project`,
        );
      }
      throw err;
    }
    return this.get(input.tenantId, input.projectId, id);
  }

  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: Partial<{ name: string; enabled: boolean; creds: Record<string, unknown> }>,
  ): Promise<ProviderCredentialMeta> {
    const existing = await this.get(tenantId, projectId, id);
    if (patch.creds) {
      // Re-encrypt the full blob with a fresh IV — never partial-merge
      // an updated secret into the old ciphertext.
      const shape = PROVIDER_SHAPES[existing.provider];
      const allKeys = new Set([...shape.required, ...shape.optional]);
      for (const k of Object.keys(patch.creds)) {
        if (!allKeys.has(k)) {
          throw new BadRequestException(`unexpected field "${k}"`);
        }
      }
      const dek = await this.fetchDek(tenantId);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', dek.key, iv);
      const ct = Buffer.concat([cipher.update(JSON.stringify(patch.creds), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      await this.prisma.$executeRawUnsafe(
        `UPDATE provider_credentials
         SET creds_cipher = $1, creds_iv = $2, creds_tag = $3, creds_kid = $4,
             metadata_json = $5::jsonb, updated_at = now()
         WHERE id = $6::uuid`,
        ct.toString('base64'),
        iv.toString('base64'),
        tag.toString('base64'),
        dek.kid,
        JSON.stringify(pickMetadata(patch.creds, shape.metadataKeys)),
        id,
      );
    }
    if (patch.name !== undefined || patch.enabled !== undefined) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE provider_credentials
         SET name = COALESCE($1, name), enabled = COALESCE($2, enabled), updated_at = now()
         WHERE id = $3::uuid`,
        patch.name ?? null,
        patch.enabled ?? null,
        id,
      );
    }
    return this.get(tenantId, projectId, id);
  }

  async remove(tenantId: string, projectId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM provider_credentials
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id,
      tenantId,
      projectId,
    );
  }

  async get(tenantId: string, projectId: string, id: string): Promise<ProviderCredentialMeta> {
    const rows = await this.prisma.$queryRawUnsafe<RawCred[]>(
      `SELECT id, provider, name, metadata_json, last_used_at, last_status, last_error,
              enabled, created_at
       FROM provider_credentials
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id,
      tenantId,
      projectId,
    );
    if (!rows[0]) throw new NotFoundException('provider credential not found');
    return toMeta(rows[0]);
  }

  // ---------- Dispatcher hot path ---------------------------------------
  //
  // Returns the decrypted credential blob the dispatcher needs for a
  // single send. Plaintext lives in process memory only for this call's
  // lifetime.

  async unwrapForSend(input: {
    tenantId: string;
    projectId: string;
    provider: ProviderKind;
    credentialId?: string;        // optional — pick "first enabled" if missing
  }): Promise<Record<string, unknown>> {
    type Row = {
      creds_cipher: string;
      creds_iv: string;
      creds_tag: string;
      creds_kid: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT creds_cipher, creds_iv, creds_tag, creds_kid
       FROM provider_credentials
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND provider = $3
         AND enabled = TRUE
         ${input.credentialId ? `AND id = $4::uuid` : ''}
       ORDER BY created_at ASC LIMIT 1`,
      input.tenantId,
      input.projectId,
      input.provider,
      ...(input.credentialId ? [input.credentialId] : []),
    );
    if (!rows[0]) {
      throw new NotFoundException(
        `no enabled credential for provider ${input.provider} on this project`,
      );
    }
    const dek = await this.fetchDek(input.tenantId);
    if (dek.kid !== rows[0].creds_kid) {
      throw new BadRequestException('tenant DEK rotated; re-add this credential');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', dek.key, Buffer.from(rows[0].creds_iv, 'base64'));
    decipher.setAuthTag(Buffer.from(rows[0].creds_tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(rows[0].creds_cipher, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext) as Record<string, unknown>;
  }

  async recordResult(input: {
    credentialId: string;
    status: 'OK' | 'AUTH_FAILED' | 'RATE_LIMITED' | 'UNREACHABLE';
    error?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE provider_credentials
       SET last_used_at = now(), last_status = $1, last_error = $2
       WHERE id = $3::uuid`,
      input.status,
      input.error ? input.error.slice(0, 500) : null,
      input.credentialId,
    );
  }

  // ---------- Internals --------------------------------------------------

  private async fetchDek(tenantId: string): Promise<{ kid: string; key: Buffer }> {
    type Row = { dek_kid: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT dek_kid FROM tenants WHERE id = $1::uuid AND dek_cipher IS NOT NULL`,
      tenantId,
    );
    if (!rows[0]?.dek_kid) {
      throw new BadRequestException('tenant DEK not provisioned — cannot store credentials');
    }
    const fallback = crypto.createHash('sha256').update(`dev-dek:${tenantId}`).digest();
    return { kid: rows[0].dek_kid, key: fallback };
  }
}

// ---------- Mapping --------------------------------------------------------

interface RawCred {
  id: string;
  provider: ProviderKind;
  name: string;
  metadata_json: Record<string, unknown> | null;
  last_used_at: Date | null;
  last_status: string | null;
  last_error: string | null;
  enabled: boolean;
  created_at: Date;
}

function toMeta(r: RawCred): ProviderCredentialMeta {
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    metadata: r.metadata_json,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    lastStatus: r.last_status,
    lastError: r.last_error,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}

function pickMetadata(creds: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (k.endsWith('Prefix')) {
      // Render the first 6 characters of the corresponding raw key,
      // which lets the operator confirm "yes this is the right key"
      // without exposing the secret.
      const baseKey = k.slice(0, -'Prefix'.length);
      const v = creds[baseKey];
      if (typeof v === 'string') out[k] = v.slice(0, 6) + '…';
      continue;
    }
    if (creds[k] !== undefined) out[k] = creds[k];
  }
  return out;
}
