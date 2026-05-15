// Email/SMS template blocks — reusable named partials.
//
// Authoring model: a "block" is the named container (slug + kind + scope).
// All actual content lives in immutable per-version rows. When a tenant
// publishes a new version, the old PUBLISHED version becomes ARCHIVED and
// the new one is wired in as the live partial.
//
// Render-time contract (lives in the messaging renderer, not here): when
// a template emits `{{> footer }}`, the renderer:
//   1. Looks up the block by (tenant, project, name). Falls back to
//      tenant-wide (project=NULL) and shared_across_projects=TRUE rows.
//   2. Resolves to the currently PUBLISHED version's id.
//   3. Writes a `template_block_usages` row pointing the outgoing message
//      at the version id it actually rendered against.
// The audit trail later answers "show me the exact partial that rendered
// in this customer's email last Tuesday."

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type BlockKind = 'HTML' | 'PLAIN' | 'MJML' | 'MIXED';
export type BlockVersionStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface TemplateBlock {
  id: string;
  tenantId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  kind: BlockKind;
  publishedVersionId: string | null;
  sharedAcrossProjects: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface TemplateBlockVersion {
  id: string;
  blockId: string;
  version: number;
  status: BlockVersionStatus;
  body: string;
  variables: unknown[];
  sampleData: Record<string, unknown>;
  notes: string | null;
  createdAt: string;
  publishedAt: string | null;
}

@Injectable()
export class TemplateBlocksService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Block CRUD --------------------------------------------------

  async listBlocks(tenantId: string, projectId?: string): Promise<TemplateBlock[]> {
    // Returns project-scoped blocks + tenant-shared blocks.
    const params: unknown[] = [tenantId];
    let projectFilter = '';
    if (projectId) {
      params.push(projectId);
      projectFilter = `OR (project_id = $${params.length}::uuid)
                       OR (project_id IS NULL AND shared_across_projects = TRUE)`;
    } else {
      projectFilter = `OR (project_id IS NULL)`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawBlock[]>(
      `SELECT * FROM template_blocks
        WHERE tenant_id = $1::uuid AND (FALSE ${projectFilter})
        ORDER BY name ASC`,
      ...params,
    );
    return rows.map(toBlock);
  }

  async getBlock(tenantId: string, id: string): Promise<TemplateBlock> {
    const rows = await this.prisma.$queryRawUnsafe<RawBlock[]>(
      `SELECT * FROM template_blocks WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (!rows.length) throw new NotFoundException(`block ${id} not found`);
    return toBlock(rows[0]);
  }

  async createBlock(tenantId: string, input: {
    name: string;
    description?: string;
    kind?: BlockKind;
    projectId?: string;
    sharedAcrossProjects?: boolean;
    tags?: string[];
    createdBy?: string;
  }): Promise<TemplateBlock> {
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(input.name)) {
      throw new BadRequestException(
        'block name must be lowercase letters, digits, or underscores ' +
        '(starting with a letter), 2–64 chars',
      );
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO template_blocks
          (id, tenant_id, project_id, name, description, kind,
           shared_across_projects, tags, created_by)
         VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8::text[],$9)`,
        id, tenantId, input.projectId ?? null,
        input.name, input.description ?? null,
        input.kind ?? 'HTML',
        input.sharedAcrossProjects ?? false,
        input.tags ?? [], input.createdBy ?? null,
      );
    } catch (err: any) {
      if (/duplicate/i.test(String(err?.message))) {
        throw new ConflictException(`block "${input.name}" already exists in this scope`);
      }
      throw err;
    }
    return this.getBlock(tenantId, id);
  }

  async deleteBlock(tenantId: string, id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM template_blocks WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (result === 0) throw new NotFoundException(`block ${id} not found`);
  }

  // ---------- Versions ----------------------------------------------------

  async listVersions(blockId: string): Promise<TemplateBlockVersion[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM template_block_versions WHERE block_id = $1::uuid ORDER BY version DESC`,
      blockId,
    );
    return rows.map(toVersion);
  }

  async getVersion(id: string): Promise<TemplateBlockVersion> {
    const rows = await this.prisma.$queryRawUnsafe<RawVersion[]>(
      `SELECT * FROM template_block_versions WHERE id = $1::uuid`,
      id,
    );
    if (!rows.length) throw new NotFoundException(`block version ${id} not found`);
    return toVersion(rows[0]);
  }

  async createDraft(blockId: string, input: {
    body: string;
    variables?: unknown[];
    sampleData?: Record<string, unknown>;
    notes?: string;
    createdBy?: string;
  }): Promise<TemplateBlockVersion> {
    if (!input.body || input.body.length > 1_000_000) {
      throw new BadRequestException('body must be non-empty and ≤1 MB');
    }
    const [next] = await this.prisma.$queryRawUnsafe<{ next: number }[]>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next
         FROM template_block_versions WHERE block_id = $1::uuid`,
      blockId,
    );
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO template_block_versions
        (id, block_id, version, body, variables, sample_data, notes, created_by)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::jsonb,$6::jsonb,$7,$8)`,
      id, blockId, next.next,
      input.body,
      JSON.stringify(input.variables ?? []),
      JSON.stringify(input.sampleData ?? {}),
      input.notes ?? null, input.createdBy ?? null,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_blocks SET updated_at = now() WHERE id = $1::uuid`,
      blockId,
    );
    return this.getVersion(id);
  }

  async publishVersion(blockId: string, versionId: string): Promise<TemplateBlockVersion> {
    const v = await this.getVersion(versionId);
    if (v.blockId !== blockId) {
      throw new BadRequestException(`version ${versionId} does not belong to block ${blockId}`);
    }
    if (v.status === 'ARCHIVED') {
      throw new BadRequestException('cannot publish an ARCHIVED version');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_block_versions
         SET status = 'ARCHIVED'
       WHERE block_id = $1::uuid AND status = 'PUBLISHED'`,
      blockId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_block_versions
         SET status = 'PUBLISHED', published_at = now()
       WHERE id = $1::uuid`,
      versionId,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE template_blocks
         SET published_version_id = $1::uuid, updated_at = now()
       WHERE id = $2::uuid`,
      versionId, blockId,
    );
    return this.getVersion(versionId);
  }

  // ---------- Render-side resolution -------------------------------------

  // Returns the PUBLISHED version body for a block looked up by name within
  // a (tenant, project) scope. The renderer calls this once per `{{> X }}`
  // it encounters.
  async resolvePublished(tenantId: string, projectId: string, name: string): Promise<{
    blockId: string;
    versionId: string;
    body: string;
    kind: BlockKind;
  } | null> {
    // First: exact project match.
    let blocks = await this.prisma.$queryRawUnsafe<RawBlock[]>(
      `SELECT * FROM template_blocks
        WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND name = $3
        LIMIT 1`,
      tenantId, projectId, name,
    );
    // Fallback: tenant-wide shared block.
    if (!blocks.length) {
      blocks = await this.prisma.$queryRawUnsafe<RawBlock[]>(
        `SELECT * FROM template_blocks
          WHERE tenant_id = $1::uuid AND project_id IS NULL
            AND shared_across_projects = TRUE AND name = $2
          LIMIT 1`,
        tenantId, name,
      );
    }
    if (!blocks.length || !blocks[0].published_version_id) return null;
    const v = await this.getVersion(blocks[0].published_version_id);
    return {
      blockId: blocks[0].id,
      versionId: v.id,
      body: v.body,
      kind: blocks[0].kind,
    };
  }

  // Renderer calls this after a render commits so we can answer the audit
  // question "which block versions were used in this message?"
  async recordUsage(input: {
    tenantId: string;
    blockVersionId: string;
    templateId?: string;
    messageId?: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO template_block_usages
        (tenant_id, block_version_id, template_id, message_id)
       VALUES ($1::uuid, $2::uuid, $3, $4)`,
      input.tenantId, input.blockVersionId,
      input.templateId ?? null, input.messageId ?? null,
    );
  }

  // ---------- Preview-render (uses sample_data) --------------------------

  // Renders a draft body against its sampleData with the simplest possible
  // mustache substitution — enough for the dashboard "Preview" button. The
  // production renderer is a different code path (full Handlebars + helpers).
  preview(body: string, sampleData: Record<string, unknown>): string {
    return body.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
      const value = (key as string).split('.').reduce<any>(
        (acc, k) => (acc == null ? acc : acc[k]),
        sampleData,
      );
      return value == null ? '' : String(value);
    });
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawBlock {
  id: string; tenant_id: string; project_id: string | null;
  name: string; description: string | null;
  kind: BlockKind; published_version_id: string | null;
  shared_across_projects: boolean; tags: string[];
  created_at: Date; updated_at: Date;
}
function toBlock(r: RawBlock): TemplateBlock {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    name: r.name, description: r.description, kind: r.kind,
    publishedVersionId: r.published_version_id,
    sharedAcrossProjects: r.shared_across_projects,
    tags: r.tags ?? [],
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

interface RawVersion {
  id: string; block_id: string; version: number;
  status: BlockVersionStatus; body: string;
  variables: unknown[]; sample_data: Record<string, unknown>;
  notes: string | null; created_at: Date; published_at: Date | null;
}
function toVersion(r: RawVersion): TemplateBlockVersion {
  return {
    id: r.id, blockId: r.block_id, version: r.version,
    status: r.status, body: r.body,
    variables: r.variables ?? [], sampleData: r.sample_data ?? {},
    notes: r.notes,
    createdAt: r.created_at.toISOString(),
    publishedAt: r.published_at?.toISOString() ?? null,
  };
}
