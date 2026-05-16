import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface ProjectRow {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  description: string | null;
  env: string;
  webhook_secret: string;
  budget_usd: string | null;
  rate_limit_rps: number | null;
  timezone: string;
  metadata_json: unknown;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface ProjectSettingsRow {
  project_id: string;
  message_retention_days: number | null;
  pii_retention_days: number | null;
  daily_send_cap: number | null;
  bounce_rate_threshold: string | null;
  quiet_hours_start: string | null;
  quiet_hours_end: string | null;
  unsubscribe_footer: string | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class ProjectService {
  constructor(private readonly prisma: PrismaService) {}

  @Audit('project.create', { resourceType: 'Project' })
  async create(
    tenantId: string,
    dto: { slug: string; name: string; description?: string; env?: 'DEVELOPMENT' | 'STAGING' | 'PRODUCTION' },
  ) {
    const secret = randomBytes(32).toString('base64url');
    const [row] = await this.prisma.$queryRawUnsafe<ProjectRow[]>(
      `INSERT INTO projects (tenant_id, slug, name, description, env, webhook_secret)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      tenantId,
      dto.slug,
      dto.name,
      dto.description ?? null,
      dto.env ?? 'DEVELOPMENT',
      secret,
    );
    return row;
  }

  list(tenantId: string) {
    return this.prisma.$queryRawUnsafe<ProjectRow[]>(
      `SELECT * FROM projects WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC`,
      tenantId,
    );
  }

  async get(tenantId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<ProjectRow[]>(
      `SELECT * FROM projects WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
      id,
      tenantId,
    );
    if (!row) throw new BadRequestException('project not found');
    return row;
  }

  @Audit('project.update', { resourceType: 'Project' })
  async update(
    tenantId: string,
    id: string,
    dto: {
      name?: string;
      description?: string;
      budgetUsd?: number;
      rateLimitRps?: number;
      timezone?: string;
    },
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<ProjectRow[]>(
      `UPDATE projects
       SET name           = COALESCE($3, name),
           description    = COALESCE($4, description),
           budget_usd     = COALESCE($5::numeric, budget_usd),
           rate_limit_rps = COALESCE($6::int, rate_limit_rps),
           timezone       = COALESCE($7, timezone),
           updated_at     = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      id,
      tenantId,
      dto.name ?? null,
      dto.description ?? null,
      dto.budgetUsd ?? null,
      dto.rateLimitRps ?? null,
      dto.timezone ?? null,
    );
    if (!row) throw new BadRequestException('project not found');
    return row;
  }

  @Audit('project.rotate_secret', { resourceType: 'Project' })
  async rotateSecret(tenantId: string, id: string) {
    const secret = randomBytes(32).toString('base64url');
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string; webhook_secret: string }[]>(
      `UPDATE projects SET webhook_secret = $3, updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING id, webhook_secret`,
      id,
      tenantId,
      secret,
    );
    if (!row) throw new BadRequestException('project not found');
    return row;
  }

  @Audit('project.delete', { resourceType: 'Project' })
  async softDelete(tenantId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE projects SET deleted_at = now(), updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING id`,
      id,
      tenantId,
    );
    if (!row) throw new BadRequestException('project not found');
  }

  getSettings(projectId: string) {
    return this.prisma.$queryRawUnsafe<ProjectSettingsRow[]>(
      `SELECT * FROM project_settings WHERE project_id = $1`,
      projectId,
    );
  }

  @Audit('project.update_settings', { resourceType: 'Project' })
  async upsertSettings(
    projectId: string,
    dto: {
      messageRetentionDays?: number;
      piiRetentionDays?: number;
      dailySendCap?: number;
      bounceRateThreshold?: number;
      quietHoursStart?: string;
      quietHoursEnd?: string;
      unsubscribeFooter?: string;
    },
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<ProjectSettingsRow[]>(
      `INSERT INTO project_settings
         (project_id, message_retention_days, pii_retention_days, daily_send_cap,
          bounce_rate_threshold, quiet_hours_start, quiet_hours_end, unsubscribe_footer)
       VALUES ($1,$2,$3,$4,$5,$6::time,$7::time,$8)
       ON CONFLICT (project_id) DO UPDATE
         SET message_retention_days = COALESCE(EXCLUDED.message_retention_days, project_settings.message_retention_days),
             pii_retention_days     = COALESCE(EXCLUDED.pii_retention_days,     project_settings.pii_retention_days),
             daily_send_cap         = COALESCE(EXCLUDED.daily_send_cap,         project_settings.daily_send_cap),
             bounce_rate_threshold  = COALESCE(EXCLUDED.bounce_rate_threshold,  project_settings.bounce_rate_threshold),
             quiet_hours_start      = COALESCE(EXCLUDED.quiet_hours_start,      project_settings.quiet_hours_start),
             quiet_hours_end        = COALESCE(EXCLUDED.quiet_hours_end,        project_settings.quiet_hours_end),
             unsubscribe_footer     = COALESCE(EXCLUDED.unsubscribe_footer,     project_settings.unsubscribe_footer),
             updated_at             = now()
       RETURNING *`,
      projectId,
      dto.messageRetentionDays ?? null,
      dto.piiRetentionDays ?? null,
      dto.dailySendCap ?? null,
      dto.bounceRateThreshold ?? null,
      dto.quietHoursStart ?? null,
      dto.quietHoursEnd ?? null,
      dto.unsubscribeFooter ?? null,
    );
    return row;
  }
}
