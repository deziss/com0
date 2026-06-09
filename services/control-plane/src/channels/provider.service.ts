// ProjectChannelProvider service.
//
// This is where plaintext provider credentials enter the platform — every
// other code path reads them already-encrypted. We accept the JSON shape the
// customer's adapter expects (e.g. {accountSid, authToken} for Twilio,
// {apiKey} for SendGrid), JSON-serialize it, and hand it to SecretsService.
//
// The data model:
//   provider_credentials — stores encrypted credentials blob per provider
//   channels             — binds (project, channel kind, provider) together;
//                          credentials_id FK links to provider_credentials

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { SecretsService } from '../secrets/secrets.service.js';
import { Audit } from '../audit/audit.interceptor.js';

export interface UpsertProviderInput {
  tenantId: string;
  projectId: string;
  channel: string;
  provider: string;
  priority?: number;
  weight?: number;
  enabled?: boolean;
  credentials: Record<string, unknown>;
  config?: Record<string, unknown>;
}

interface ProviderCredRow {
  id: string;
  tenant_id: string;
  project_id: string;
  provider: string;
  name: string;
  creds_cipher: Buffer;
  creds_iv: Buffer;
  creds_tag: Buffer;
  creds_kid: string;
  enabled: boolean;
  created_at: Date;
}

interface ChannelWithCreds {
  id: string;
  kind: string;
  provider: string;
  is_primary: boolean;
  is_enabled: boolean;
  weight: number;
  config_json: unknown;
  credentials_id: string | null;
  cred_name: string | null;
}

@Injectable()
export class ProviderConfigService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
  ) {}

  @Audit('provider.upsert', { resourceType: 'Channel' })
  async upsert(input: UpsertProviderInput) {
    const blob = await this.secrets.encryptForTenant(
      input.tenantId,
      Buffer.from(JSON.stringify(input.credentials), 'utf8'),
    );

    // Store credentials in the dedicated table.
    const credName = `${input.provider}-${input.channel}-${Date.now()}`;
    const [cred] = await this.prisma.$queryRawUnsafe<ProviderCredRow[]>(
      `INSERT INTO provider_credentials
         (tenant_id, project_id, provider, name, creds_cipher, creds_iv, creds_tag, creds_kid)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.provider,
      credName,
      blob.cipher,
      blob.iv,
      blob.authTag,
      blob.kid,
    );

    // Upsert a channels row binding the project to this provider.
    const [channel] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO channels
         (tenant_id, project_id, kind, provider, credentials_id,
          is_enabled, weight, config_json)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::uuid,$6,$7,$8::jsonb)
       ON CONFLICT (project_id, kind, provider) DO UPDATE
         SET credentials_id = EXCLUDED.credentials_id,
             is_enabled      = EXCLUDED.is_enabled,
             weight          = EXCLUDED.weight,
             config_json     = COALESCE(EXCLUDED.config_json, channels.config_json),
             updated_at      = now()
       RETURNING id`,
      input.tenantId,
      input.projectId,
      input.channel,
      input.provider,
      cred.id,
      input.enabled ?? true,
      input.weight ?? 100,
      input.config ? JSON.stringify(input.config) : null,
    );

    return { channelId: channel.id, credentialsId: cred.id };
  }

  async list(tenantId: string, projectId: string): Promise<ChannelWithCreds[]> {
    return this.prisma.$queryRawUnsafe<ChannelWithCreds[]>(
      `SELECT c.id, c.kind, c.provider, c.is_primary, c.is_enabled, c.weight,
              c.config_json, c.credentials_id, pc.name AS cred_name
       FROM channels c
       LEFT JOIN provider_credentials pc ON pc.id = c.credentials_id
       WHERE c.tenant_id = $1::uuid AND c.project_id = $2::uuid AND c.deleted_at IS NULL
       ORDER BY c.kind ASC, c.weight DESC`,
      tenantId,
      projectId,
    );
  }

  async revealCredentials(
    tenantId: string,
    projectId: string,
    channelId: string,
  ): Promise<Record<string, unknown>> {
    const [row] = await this.prisma.$queryRawUnsafe<{
      creds_cipher: Buffer;
      creds_iv: Buffer;
      creds_tag: Buffer;
      creds_kid: string;
    }[]>(
      `SELECT pc.creds_cipher, pc.creds_iv, pc.creds_tag, pc.creds_kid
       FROM channels c
       JOIN provider_credentials pc ON pc.id = c.credentials_id
       WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid AND c.project_id = $3::uuid`,
      channelId, tenantId, projectId,
    );
    if (!row) throw new NotFoundException('provider not found');
    const buf = await this.secrets.decryptForTenant(tenantId, {
      cipher: row.creds_cipher,
      iv: row.creds_iv,
      authTag: row.creds_tag,
      kid: row.creds_kid,
    });
    return JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
  }

  @Audit('provider.delete', { resourceType: 'Channel' })
  async delete(tenantId: string, projectId: string, channelId: string): Promise<void> {
    const [row] = await this.prisma.$queryRawUnsafe<{ credentials_id: string | null }[]>(
      `SELECT credentials_id FROM channels
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      channelId, tenantId, projectId,
    );
    if (!row) throw new NotFoundException('provider not found');

    await this.prisma.$executeRawUnsafe(
      `UPDATE channels SET deleted_at = now(), updated_at = now()
       WHERE id = $1::uuid`,
      channelId,
    );
    if (row.credentials_id) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE provider_credentials SET enabled = FALSE, updated_at = now()
         WHERE id = $1::uuid`,
        row.credentials_id,
      );
    }
  }
}
