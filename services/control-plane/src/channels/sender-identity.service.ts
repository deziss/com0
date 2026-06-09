import { Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

export type SenderKind = 'PHONE_LONG_CODE' | 'PHONE_SHORT_CODE' | 'PHONE_TOLL_FREE' | 'ALPHANUMERIC_SENDER_ID' | 'EMAIL_DOMAIN' | 'EMAIL_ADDRESS' | 'WHATSAPP_BUSINESS_NUMBER' | 'RCS_AGENT' | 'PUSH_BUNDLE_IOS' | 'PUSH_PROJECT_ANDROID' | 'SOCIAL_ACCOUNT';

export type SenderStatus = 'PENDING' | 'VERIFYING' | 'VERIFIED' | 'ACTIVE' | 'SUSPENDED' | 'RETIRED' | 'REJECTED';

export interface CreateSenderInput {
  tenantId: string;
  projectId: string;
  channel: string;
  kind: SenderKind;
  address: string;
  displayName: string;
  provider?: string;
  countryCode?: string;
  capabilities?: string[];
  config?: Record<string, unknown>;
}

interface SenderRow {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  kind: string;
  display_name: string;
  address: string;
  provider: string | null;
  status: string;
  capabilities: string[];
  country_code: string | null;
  is_default: boolean;
  config_json: unknown;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class SenderIdentityService {
  constructor(private readonly prisma: PrismaService) {}

  @Audit('sender_identity.create', { resourceType: 'SenderIdentity' })
  async create(input: CreateSenderInput): Promise<SenderRow> {
    const initialStatus: SenderStatus =
      input.kind === 'EMAIL_DOMAIN' ? 'VERIFYING' : 'PENDING';

    const config = input.kind === 'EMAIL_DOMAIN'
      ? {
          ...input.config,
          dkimSelector: `com0-${randomBytes(4).toString('hex')}`,
          verificationToken: randomBytes(24).toString('hex'),
        }
      : (input.config ?? {});

    const [row] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `INSERT INTO sender_identities
         (tenant_id, project_id, channel, kind, display_name, address,
          provider, country_code, capabilities, status, config_json)
       VALUES ($1::uuid,$2::uuid,$3,$4::"SenderKind",$5,$6,$7,$8,$9::text[],$10::"SenderStatus",$11::jsonb)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.channel,
      input.kind,
      input.displayName,
      input.address,
      input.provider ?? null,
      input.countryCode ?? null,
      input.capabilities ?? [],
      initialStatus,
      JSON.stringify(config),
    );
    return row;
  }

  async list(tenantId: string, projectId: string, kindPrefix?: string): Promise<SenderRow[]> {
    const params: unknown[] = [tenantId, projectId];
    let kindFilter = '';
    if (kindPrefix) {
      params.push(`${kindPrefix.toUpperCase()}%`);
      kindFilter = `AND kind LIKE $${params.length}`;
    }
    return this.prisma.$queryRawUnsafe<SenderRow[]>(
      `SELECT * FROM sender_identities
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${kindFilter}
       ORDER BY kind ASC, created_at DESC`,
      ...params,
    );
  }

  async get(tenantId: string, projectId: string, id: string): Promise<SenderRow> {
    const [row] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `SELECT * FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id, tenantId, projectId,
    );
    if (!row) throw new NotFoundException('sender identity not found');
    return row;
  }

  @Audit('sender_identity.update', { resourceType: 'SenderIdentity' })
  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: {
      displayName?: string | null;
      capabilities?: string[];
      provider?: string | null;
      status?: SenderStatus;
      config?: Record<string, unknown>;
    },
  ): Promise<SenderRow> {
    await this.get(tenantId, projectId, id);
    const [row] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `UPDATE sender_identities
       SET display_name  = COALESCE($4, display_name),
           capabilities  = COALESCE($5::text[], capabilities),
           provider      = COALESCE($6, provider),
           status        = COALESCE($7::"SenderStatus", status),
           config_json   = COALESCE($8::jsonb, config_json),
           updated_at    = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       RETURNING *`,
      id,
      tenantId,
      projectId,
      patch.displayName ?? null,
      patch.capabilities ?? null,
      patch.provider ?? null,
      patch.status ?? null,
      patch.config ? JSON.stringify(patch.config) : null,
    );
    return row;
  }

  @Audit('sender_identity.verify', { resourceType: 'SenderIdentity' })
  async markVerified(tenantId: string, projectId: string, id: string): Promise<SenderRow> {
    await this.get(tenantId, projectId, id);
    const [row] = await this.prisma.$queryRawUnsafe<SenderRow[]>(
      `UPDATE sender_identities
       SET status = 'ACTIVE', verified_at = now(), updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       RETURNING *`,
      id, tenantId, projectId,
    );
    return row;
  }

  @Audit('sender_identity.delete', { resourceType: 'SenderIdentity' })
  async delete(tenantId: string, projectId: string, id: string): Promise<void> {
    await this.get(tenantId, projectId, id);
    await this.prisma.$executeRawUnsafe(
      `UPDATE sender_identities
       SET status = 'RETIRED', retired_at = now(), updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id, tenantId, projectId,
    );
  }
}
