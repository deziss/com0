// AI agent prompt library.
//
// Two surfaces:
//
//   • list() — returns built-ins + tenant-authored entries for a
//     project, with the tenant's edited copies taking precedence over
//     the built-in they were cloned from.
//
//   • clone() — copies a built-in into the tenant's library so
//     subsequent edits don't mutate the platform-shipped row.
//
// We deliberately keep tenant edits as a separate row (with
// `cloned_from_id` pointing at the source) instead of overlaying
// patches, so a "what does this prompt actually say?" question is
// always answered by a single row read.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PromptCategory =
  | 'SUPPORT'
  | 'SALES'
  | 'OPS'
  | 'CONTENT'
  | 'SAFETY'
  | 'ROUTING'
  | 'ANALYTICS'
  | 'TRANSLATION';

export interface PromptEntry {
  id: string;
  slug: string;
  name: string;
  category: PromptCategory;
  description: string | null;
  systemPrompt: string;
  suggestedTools: string[];
  suggestedModel: string | null;
  // Where the entry came from.
  isBuiltIn: boolean;
  clonedFromId: string | null;
  createdAt: string;
  updatedAt: string;
}

const MAX_PROMPT_LENGTH = 64 * 1024;

@Injectable()
export class PromptLibraryService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Reads ------------------------------------------------------

  async list(input: {
    tenantId: string;
    projectId: string;
    category?: PromptCategory;
  }): Promise<PromptEntry[]> {
    type Row = RawEntry;
    // Both built-ins (tenant_id IS NULL) and tenant-authored rows for
    // this project. The dashboard shows them with separate badges.
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM prompt_library_entries
       WHERE (tenant_id IS NULL OR (tenant_id = $1::uuid AND project_id = $2::uuid))
         ${input.category ? `AND category = $3` : ''}
       ORDER BY tenant_id NULLS FIRST, category ASC, name ASC`,
      input.tenantId,
      input.projectId,
      ...(input.category ? [input.category] : []),
    );

    // If the tenant cloned a built-in, hide the built-in from the list
    // — operators want one row per concept, not "Tier-1 Support" plus
    // "Tier-1 Support (your copy)".
    const clonedSourceIds = new Set(
      rows.filter((r) => r.cloned_from_id).map((r) => r.cloned_from_id!),
    );
    return rows
      .filter((r) => !(r.tenant_id === null && clonedSourceIds.has(r.id)))
      .map(toEntry);
  }

  async get(tenantId: string, id: string): Promise<PromptEntry> {
    type Row = RawEntry;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM prompt_library_entries
       WHERE id = $1::uuid AND (tenant_id IS NULL OR tenant_id = $2::uuid) LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('prompt entry not found');
    return toEntry(rows[0]);
  }

  // ---------- Writes -----------------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    slug: string;
    name: string;
    category: PromptCategory;
    description?: string;
    systemPrompt: string;
    suggestedTools?: string[];
    suggestedModel?: string;
    createdBy: string;
  }): Promise<PromptEntry> {
    if (!/^[a-z][a-z0-9/_-]{1,79}$/.test(input.slug)) {
      throw new BadRequestException(
        `slug must start with a-z, be 2..80 chars, and use only [a-z0-9/_-]`,
      );
    }
    if (input.systemPrompt.length === 0 || input.systemPrompt.length > MAX_PROMPT_LENGTH) {
      throw new BadRequestException(
        `systemPrompt must be 1..${MAX_PROMPT_LENGTH} characters`,
      );
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO prompt_library_entries
          (id, tenant_id, project_id, slug, name, category, description,
           system_prompt, suggested_tools, suggested_model, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9::text[], $10, $11::uuid)`,
        id,
        input.tenantId,
        input.projectId,
        input.slug,
        input.name,
        input.category,
        input.description ?? null,
        input.systemPrompt,
        input.suggestedTools ?? [],
        input.suggestedModel ?? null,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test(err instanceof Error ? err.message : '')) {
        throw new BadRequestException(
          `prompt with slug "${input.slug}" already exists in this project`,
        );
      }
      throw err;
    }
    return this.get(input.tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      systemPrompt: string;
      suggestedTools: string[];
      suggestedModel: string | null;
    }>,
  ): Promise<PromptEntry> {
    const existing = await this.get(tenantId, id);
    if (existing.isBuiltIn) {
      throw new ForbiddenException(
        'built-in prompts are read-only. Clone first, then edit your copy.',
      );
    }
    if (
      patch.systemPrompt !== undefined &&
      (patch.systemPrompt.length === 0 || patch.systemPrompt.length > MAX_PROMPT_LENGTH)
    ) {
      throw new BadRequestException(
        `systemPrompt must be 1..${MAX_PROMPT_LENGTH} characters`,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE prompt_library_entries
       SET name = COALESCE($1, name),
           description = $2,
           system_prompt = COALESCE($3, system_prompt),
           suggested_tools = COALESCE($4::text[], suggested_tools),
           suggested_model = $5,
           updated_at = now()
       WHERE id = $6::uuid AND tenant_id = $7::uuid`,
      patch.name ?? null,
      patch.description ?? null,
      patch.systemPrompt ?? null,
      patch.suggestedTools ?? null,
      patch.suggestedModel ?? null,
      id,
      tenantId,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    const existing = await this.get(tenantId, id);
    if (existing.isBuiltIn) {
      throw new ForbiddenException('cannot delete a built-in entry');
    }
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM prompt_library_entries WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async clone(input: {
    tenantId: string;
    projectId: string;
    sourceId: string;
    createdBy: string;
  }): Promise<PromptEntry> {
    const source = await this.get(input.tenantId, input.sourceId);
    // The cloned slug includes a `-copy-N` suffix until we find one
    // that doesn't collide. Operators rename in the editor.
    let slug = `${source.slug}-copy`;
    for (let i = 1; i < 100; i++) {
      const probe = i === 1 ? slug : `${slug}-${i}`;
      try {
        return await this.createCloned(input, source, probe);
      } catch (err) {
        if (err instanceof BadRequestException && /already exists/.test(err.message)) {
          slug = `${source.slug}-copy`;
          continue;
        }
        throw err;
      }
    }
    throw new BadRequestException('could not find a free slug for the clone — rename existing copies');
  }

  private async createCloned(
    input: { tenantId: string; projectId: string; createdBy: string },
    source: PromptEntry,
    slug: string,
  ): Promise<PromptEntry> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO prompt_library_entries
        (id, tenant_id, project_id, slug, name, category, description,
         system_prompt, suggested_tools, suggested_model, cloned_from_id, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9::text[], $10, $11::uuid, $12::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      slug,
      `${source.name} (your copy)`,
      source.category,
      source.description,
      source.systemPrompt,
      source.suggestedTools,
      source.suggestedModel,
      source.isBuiltIn ? source.id : (source.clonedFromId ?? source.id),
      input.createdBy,
    );
    return this.get(input.tenantId, id);
  }
}

// ---------- Mapping --------------------------------------------------------

interface RawEntry {
  id: string;
  tenant_id: string | null;
  slug: string;
  name: string;
  category: PromptCategory;
  description: string | null;
  system_prompt: string;
  suggested_tools: string[];
  suggested_model: string | null;
  cloned_from_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function toEntry(r: RawEntry): PromptEntry {
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    category: r.category,
    description: r.description,
    systemPrompt: r.system_prompt,
    suggestedTools: r.suggested_tools,
    suggestedModel: r.suggested_model,
    isBuiltIn: r.tenant_id === null,
    clonedFromId: r.cloned_from_id,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
