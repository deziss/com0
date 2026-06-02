import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface WorkflowRow {
  id: string;
  tenant_id: string;
  project_id: string;
  slug: string;
  name: string;
  description: string | null;
  status: string;
  active_version_id: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface VersionRow {
  id: string;
  workflow_id: string;
  version: number;
  dsl_json: unknown;
  compiled_json: unknown | null;
  created_by_id: string | null;
  created_at: Date;
}

@Injectable()
export class WorkflowService {
  constructor(private readonly prisma: PrismaService) {}

  list(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `SELECT w.*, wv.version AS active_version_number
       FROM workflows w
       LEFT JOIN workflow_versions wv ON wv.id = w.active_version_id
       WHERE w.project_id = $1 AND w.tenant_id = $2 AND w.deleted_at IS NULL
       ORDER BY w.updated_at DESC`,
      projectId,
      tenantId,
    );
  }

  async get(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `SELECT * FROM workflows
       WHERE id = $1 AND project_id = $2 AND tenant_id = $3 AND deleted_at IS NULL`,
      id,
      projectId,
      tenantId,
    );
    if (!row) throw new BadRequestException('workflow not found');
    return row;
  }

  @Audit('workflow.create', { resourceType: 'Workflow' })
  async create(
    tenantId: string,
    projectId: string,
    dto: { slug: string; name: string; description?: string; dsl: unknown; triggers?: unknown },
  ) {
    const [wf] = await this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `INSERT INTO workflows (tenant_id, project_id, slug, name, description, triggers_json)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)
       RETURNING *`,
      tenantId,
      projectId,
      dto.slug,
      dto.name,
      dto.description ?? null,
      dto.triggers ? JSON.stringify(dto.triggers) : null,
    );
    const [ver] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
      `INSERT INTO workflow_versions (workflow_id, version, dsl_json)
       VALUES ($1, 1, $2::jsonb)
       RETURNING *`,
      wf.id,
      JSON.stringify(dto.dsl),
    );
    return { workflow: wf, version: ver };
  }

  @Audit('workflow.update', { resourceType: 'Workflow' })
  async update(
    tenantId: string,
    projectId: string,
    id: string,
    dto: { name?: string; description?: string; dsl?: unknown; triggers?: unknown },
  ) {
    await this.get(tenantId, projectId, id);
    let newVersion: VersionRow | undefined;
    if (dto.dsl !== undefined) {
      const [{ max_ver }] = await this.prisma.$queryRawUnsafe<{ max_ver: number }[]>(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM workflow_versions WHERE workflow_id = $1`,
        id,
      );
      [newVersion] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
        `INSERT INTO workflow_versions (workflow_id, version, dsl_json)
         VALUES ($1, $2, $3::jsonb)
         RETURNING *`,
        id,
        (max_ver ?? 0) + 1,
        JSON.stringify(dto.dsl),
      );
    }
    const [updated] = await this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `UPDATE workflows
       SET name          = COALESCE($3, name),
           description   = COALESCE($4, description),
           triggers_json = COALESCE($5::jsonb, triggers_json),
           updated_at    = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      id,
      tenantId,
      dto.name ?? null,
      dto.description ?? null,
      dto.triggers ? JSON.stringify(dto.triggers) : null,
    );
    return { workflow: updated, newVersion };
  }

  @Audit('workflow.publish', { resourceType: 'Workflow' })
  async publish(
    tenantId: string,
    projectId: string,
    id: string,
    publishedByUserId: string,
    versionId?: string,
  ) {
    await this.get(tenantId, projectId, id);
    let targetVersionId = versionId;
    if (!targetVersionId) {
      const [latest] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM workflow_versions WHERE workflow_id = $1 ORDER BY version DESC LIMIT 1`,
        id,
      );
      if (!latest) throw new BadRequestException('no version to publish');
      targetVersionId = latest.id;
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE workflow_versions SET created_by_id = $2 WHERE id = $1`,
      targetVersionId,
      publishedByUserId,
    );
    const [row] = await this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `UPDATE workflows
       SET status = 'PUBLISHED', active_version_id = $3, updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      id,
      tenantId,
      targetVersionId,
    );
    return row;
  }

  @Audit('workflow.archive', { resourceType: 'Workflow' })
  async archive(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<WorkflowRow[]>(
      `UPDATE workflows
       SET status = 'ARCHIVED', active_version_id = NULL, updated_at = now()
       WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
       RETURNING *`,
      id,
      tenantId,
    );
    if (!row) throw new BadRequestException('workflow not found');
    return row;
  }

  @Audit('workflow.delete', { resourceType: 'Workflow' })
  async delete(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `UPDATE workflows
       SET deleted_at = now(), updated_at = now(),
           status = 'ARCHIVED', active_version_id = NULL
       WHERE id = $1 AND project_id = $2 AND tenant_id = $3 AND deleted_at IS NULL
       RETURNING id`,
      id,
      projectId,
      tenantId,
    );
    if (!row) throw new BadRequestException('workflow not found');
  }

  listVersions(workflowId: string) {
    return this.prisma.$queryRawUnsafe<VersionRow[]>(
      `SELECT * FROM workflow_versions WHERE workflow_id = $1 ORDER BY version DESC`,
      workflowId,
    );
  }

  async getVersion(workflowId: string, versionId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<VersionRow[]>(
      `SELECT * FROM workflow_versions WHERE id = $1 AND workflow_id = $2`,
      versionId,
      workflowId,
    );
    if (!row) throw new BadRequestException('version not found');
    return row;
  }

  // Called by WorkflowController for manual trigger — returns run metadata
  async recordTrigger(
    workflowId: string,
    dto: { triggerKind: string; triggerPayload?: unknown; triggerSource?: string },
  ) {
    const [wf] = await this.prisma.$queryRawUnsafe<{ active_version_id: string | null }[]>(
      `SELECT active_version_id FROM workflows WHERE id = $1 AND deleted_at IS NULL`,
      workflowId,
    );
    if (!wf?.active_version_id) {
      throw new BadRequestException('workflow has no published version to trigger');
    }
    return { workflowId, activeVersionId: wf.active_version_id, ...dto };
  }
}
