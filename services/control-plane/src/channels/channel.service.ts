import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface ChannelRow {
  id: string;
  tenant_id: string;
  project_id: string;
  kind: string;
  provider: string;
  credentials_id: string | null;
  is_primary: boolean;
  is_enabled: boolean;
  weight: number;
  config_json: unknown;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface SendLimitRow {
  id: string;
  channel_id: string;
  window: string;
  max_count: number;
  created_at: Date;
}

const CHANNEL_KINDS = ['EMAIL', 'SMS', 'WHATSAPP', 'RCS', 'VOICE', 'PUSH', 'IN_APP', 'SOCIAL_DM'] as const;

@Injectable()
export class ChannelService {
  constructor(private readonly prisma: PrismaService) {}

  list(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `SELECT * FROM channels
       WHERE project_id = $1::uuid AND tenant_id = $2::uuid AND deleted_at IS NULL
       ORDER BY kind, is_primary DESC`,
      projectId,
      tenantId,
    );
  }

  async get(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `SELECT * FROM channels
       WHERE id = $1::uuid AND project_id = $2::uuid AND tenant_id = $3::uuid AND deleted_at IS NULL`,
      id,
      projectId,
      tenantId,
    );
    if (!row) throw new BadRequestException('channel not found');
    return row;
  }

  @Audit('channel.create', { resourceType: 'Channel' })
  async create(
    tenantId: string,
    projectId: string,
    dto: {
      kind: string;
      provider: string;
      credentialsId?: string;
      isPrimary?: boolean;
      weight?: number;
      configJson?: unknown;
    },
  ) {
    if (!CHANNEL_KINDS.includes(dto.kind as any)) {
      throw new BadRequestException(`invalid channel kind: ${dto.kind}`);
    }
    if (dto.isPrimary) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE channels SET is_primary = FALSE, updated_at = now()
         WHERE project_id = $1::uuid AND kind = $2 AND is_primary AND deleted_at IS NULL`,
        projectId,
        dto.kind,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `INSERT INTO channels
         (tenant_id, project_id, kind, provider, credentials_id, is_primary, weight, config_json)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::uuid,$6,$7,$8::jsonb)
       RETURNING *`,
      tenantId,
      projectId,
      dto.kind,
      dto.provider,
      dto.credentialsId ?? null,
      dto.isPrimary ?? false,
      dto.weight ?? 100,
      dto.configJson ? JSON.stringify(dto.configJson) : null,
    );
    return row;
  }

  @Audit('channel.update', { resourceType: 'Channel' })
  async update(
    tenantId: string,
    projectId: string,
    id: string,
    dto: {
      provider?: string;
      credentialsId?: string;
      isPrimary?: boolean;
      isEnabled?: boolean;
      weight?: number;
      configJson?: unknown;
    },
  ) {
    if (dto.isPrimary) {
      const channel = await this.get(tenantId, projectId, id);
      await this.prisma.$executeRawUnsafe(
        `UPDATE channels SET is_primary = FALSE, updated_at = now()
         WHERE project_id = $1::uuid AND kind = $2 AND is_primary AND deleted_at IS NULL AND id != $3::uuid`,
        projectId,
        channel.kind,
        id,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `UPDATE channels
       SET provider       = COALESCE($4, provider),
           credentials_id = COALESCE($5::uuid, credentials_id),
           is_primary     = COALESCE($6::boolean, is_primary),
           is_enabled     = COALESCE($7::boolean, is_enabled),
           weight         = COALESCE($8::smallint, weight),
           config_json    = COALESCE($9::jsonb, config_json),
           updated_at     = now()
       WHERE id = $1::uuid AND project_id = $2::uuid AND tenant_id = $3::uuid AND deleted_at IS NULL
       RETURNING *`,
      id,
      projectId,
      tenantId,
      dto.provider ?? null,
      dto.credentialsId ?? null,
      dto.isPrimary ?? null,
      dto.isEnabled ?? null,
      dto.weight ?? null,
      dto.configJson ? JSON.stringify(dto.configJson) : null,
    );
    if (!row) throw new BadRequestException('channel not found');
    return row;
  }

  @Audit('channel.delete', { resourceType: 'Channel' })
  async delete(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE channels SET deleted_at = now(), updated_at = now()
       WHERE id = $1::uuid AND project_id = $2::uuid AND tenant_id = $3::uuid AND deleted_at IS NULL
       RETURNING id`,
      id,
      projectId,
      tenantId,
    );
    if (!row) throw new BadRequestException('channel not found');
  }

  setSendLimit(channelId: string, window: 'SECOND' | 'MINUTE' | 'HOUR' | 'DAY', maxCount: number) {
    return this.prisma.$queryRawUnsafe<SendLimitRow[]>(
      `INSERT INTO channel_send_limits (channel_id, "window", max_count)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (channel_id, "window") DO UPDATE SET max_count = EXCLUDED.max_count
       RETURNING *`,
      channelId,
      window,
      maxCount,
    );
  }

  getSendLimits(channelId: string) {
    return this.prisma.$queryRawUnsafe<SendLimitRow[]>(
      `SELECT * FROM channel_send_limits WHERE channel_id = $1::uuid ORDER BY "window"`,
      channelId,
    );
  }

  // Hot path used by dispatchers to find the active provider for a project+channel
  primaryForProject(projectId: string, kind: string) {
    return this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `SELECT * FROM channels
       WHERE project_id = $1::uuid AND kind = $2 AND is_primary AND is_enabled AND deleted_at IS NULL
       LIMIT 1`,
      projectId,
      kind,
    );
  }

  // All enabled channels for LCR routing (ordered by weight desc)
  enabledForProject(projectId: string, kind: string) {
    return this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `SELECT * FROM channels
       WHERE project_id = $1::uuid AND kind = $2 AND is_enabled AND deleted_at IS NULL
       ORDER BY weight DESC`,
      projectId,
      kind,
    );
  }
}
