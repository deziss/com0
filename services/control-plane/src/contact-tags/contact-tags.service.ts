// Custom contact tags + tag-based segment helpers.
//
// Three surfaces:
//
//   • Tag dictionary CRUD (per-project list of allowed tags)
//   • Per-contact apply / remove with bulk variants
//   • Reverse lookup: "give me every contact with this tag", paged
//
// We layer a small "auto" vs "manual" distinction on top because
// agents + workflows tag contacts at scale and operators routinely
// want to clear stale auto-tags without wiping their hand-curated
// labels.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TagKind = 'manual' | 'auto';
export type TagSource = 'OPERATOR' | 'WORKFLOW' | 'AGENT' | 'IMPORT';

export interface ContactTag {
  id: string;
  projectId: string;
  slug: string;
  displayName: string;
  description: string | null;
  color: string | null;
  kind: TagKind;
  createdAt: string;
  // Filled in only when read via list/listWithCounts.
  contactCount?: number;
}

@Injectable()
export class ContactTagsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Tag dictionary CRUD ---------------------------------------

  async list(tenantId: string, projectId: string): Promise<ContactTag[]> {
    type Row = RawTag & { contact_count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT t.*, COUNT(a.contact_id)::bigint AS contact_count
       FROM contact_tags t
       LEFT JOIN contact_tag_assignments a ON a.tag_id = t.id
       WHERE t.tenant_id = $1::uuid AND t.project_id = $2::uuid
       GROUP BY t.id
       ORDER BY t.kind ASC, t.slug ASC`,
      tenantId,
      projectId,
    );
    return rows.map((r) => ({ ...toTag(r), contactCount: Number(r.contact_count) }));
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    slug: string;
    displayName: string;
    description?: string;
    color?: string;
    kind?: TagKind;
  }): Promise<ContactTag> {
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(input.slug)) {
      throw new BadRequestException(
        'slug must start with a-z and contain only a-z, 0-9, _, - (max 41 chars)',
      );
    }
    if (input.color && !/^#[0-9a-f]{6}$/i.test(input.color)) {
      throw new BadRequestException('color must be a #RRGGBB hex string');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO contact_tags
          (id, tenant_id, project_id, slug, display_name, description, color, kind)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)`,
        id,
        input.tenantId,
        input.projectId,
        input.slug,
        input.displayName,
        input.description ?? null,
        input.color ?? null,
        input.kind ?? 'manual',
      );
    } catch (err) {
      if (/unique/i.test(err instanceof Error ? err.message : '')) {
        throw new BadRequestException(`a tag with slug "${input.slug}" already exists`);
      }
      throw err;
    }
    return this.get(input.tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    patch: Partial<{ displayName: string; description: string | null; color: string | null }>,
  ): Promise<ContactTag> {
    if (patch.color && !/^#[0-9a-f]{6}$/i.test(patch.color)) {
      throw new BadRequestException('color must be a #RRGGBB hex string');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_tags
       SET display_name = COALESCE($1, display_name),
           description = $2,
           color = $3,
           updated_at = now()
       WHERE id = $4::uuid AND tenant_id = $5::uuid`,
      patch.displayName ?? null,
      patch.description ?? null,
      patch.color ?? null,
      id,
      tenantId,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM contact_tags WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async get(tenantId: string, id: string): Promise<ContactTag> {
    type Row = RawTag;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM contact_tags WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('tag not found');
    return toTag(rows[0]);
  }

  // ---------- Per-contact apply / remove --------------------------------

  async applyToContact(input: {
    tenantId: string;
    projectId: string;
    contactId: string;
    tagSlug: string;
    appliedByKind?: TagSource;
    appliedById?: string;
  }): Promise<void> {
    type Row = { id: string };
    const tagRows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id FROM contact_tags
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND slug = $3 LIMIT 1`,
      input.tenantId,
      input.projectId,
      input.tagSlug,
    );
    if (!tagRows[0]) throw new NotFoundException(`tag "${input.tagSlug}" not found`);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO contact_tag_assignments
        (contact_id, tag_id, applied_by_kind, applied_by_id)
       VALUES ($1::uuid, $2::uuid, $3, $4::uuid)
       ON CONFLICT (contact_id, tag_id) DO NOTHING`,
      input.contactId,
      tagRows[0].id,
      input.appliedByKind ?? 'OPERATOR',
      input.appliedById ?? null,
    );
  }

  async removeFromContact(input: {
    tenantId: string;
    projectId: string;
    contactId: string;
    tagSlug: string;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM contact_tag_assignments
       WHERE contact_id = $1::uuid
         AND tag_id IN (
           SELECT id FROM contact_tags
           WHERE tenant_id = $2::uuid AND project_id = $3::uuid AND slug = $4
         )`,
      input.contactId,
      input.tenantId,
      input.projectId,
      input.tagSlug,
    );
  }

  async tagsForContact(tenantId: string, contactId: string): Promise<ContactTag[]> {
    type Row = RawTag & { applied_at: Date; applied_by_kind: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT t.*, a.applied_at, a.applied_by_kind
       FROM contact_tag_assignments a
       JOIN contact_tags t ON t.id = a.tag_id
       WHERE a.contact_id = $1::uuid AND t.tenant_id = $2::uuid
       ORDER BY a.applied_at DESC`,
      contactId,
      tenantId,
    );
    return rows.map(toTag);
  }

  // ---------- Bulk operations -------------------------------------------

  // "Apply tag X to every contact in this list / matching this filter."
  // Idempotent (existing assignments stay intact). Returns the count of
  // *new* assignments so the dashboard can render "Tagged 1,247 new
  // contacts" instead of the misleading "Tagged 9,000 contacts" when
  // most were already tagged.
  async bulkApply(input: {
    tenantId: string;
    projectId: string;
    tagSlug: string;
    contactIds: string[];
    appliedByKind?: TagSource;
    appliedById?: string;
  }): Promise<{ added: number }> {
    if (input.contactIds.length === 0) return { added: 0 };
    type TagRow = { id: string };
    const tagRows = await this.prisma.$queryRawUnsafe<TagRow[]>(
      `SELECT id FROM contact_tags
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND slug = $3 LIMIT 1`,
      input.tenantId,
      input.projectId,
      input.tagSlug,
    );
    if (!tagRows[0]) throw new NotFoundException(`tag "${input.tagSlug}" not found`);

    const result = await this.prisma.$executeRawUnsafe<number>(
      `INSERT INTO contact_tag_assignments
        (contact_id, tag_id, applied_by_kind, applied_by_id)
       SELECT id, $1::uuid, $2, $3::uuid
       FROM contacts
       WHERE id = ANY($4::uuid[]) AND "tenantId" = $5::uuid AND "projectId" = $6::uuid
       ON CONFLICT (contact_id, tag_id) DO NOTHING`,
      tagRows[0].id,
      input.appliedByKind ?? 'OPERATOR',
      input.appliedById ?? null,
      input.contactIds,
      input.tenantId,
      input.projectId,
    );
    return { added: typeof result === 'number' ? result : 0 };
  }

  // Bulk remove — by tag, restricted by the optional `kind` filter.
  // Operators use `kind=auto` to wipe stale agent-applied tags
  // without touching their hand-curated VIP / High-value labels.
  async bulkRemoveByTag(input: {
    tenantId: string;
    projectId: string;
    tagSlug: string;
    kind?: TagSource;
  }): Promise<{ removed: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `DELETE FROM contact_tag_assignments a
       USING contact_tags t
       WHERE a.tag_id = t.id
         AND t.tenant_id = $1::uuid AND t.project_id = $2::uuid AND t.slug = $3
         ${input.kind ? `AND a.applied_by_kind = $4` : ''}`,
      input.tenantId,
      input.projectId,
      input.tagSlug,
      ...(input.kind ? [input.kind] : []),
    );
    return { removed: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reverse lookup --------------------------------------------

  async contactsWithTag(
    tenantId: string,
    projectId: string,
    tagSlug: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<{ contactIds: string[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    type Row = { contact_id: string; applied_at: Date };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT a.contact_id, a.applied_at
       FROM contact_tag_assignments a
       JOIN contact_tags t ON t.id = a.tag_id
       WHERE t.tenant_id = $1::uuid AND t.project_id = $2::uuid AND t.slug = $3
         ${opts.cursor ? `AND a.applied_at < $5::timestamptz` : ''}
       ORDER BY a.applied_at DESC
       LIMIT $4`,
      tenantId,
      projectId,
      tagSlug,
      limit + 1,
      ...(opts.cursor ? [opts.cursor] : []),
    );
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      contactIds: page.map((r) => r.contact_id),
      nextCursor: hasMore ? page[page.length - 1].applied_at.toISOString() : null,
    };
  }
}

// ---------- Mapping --------------------------------------------------------

interface RawTag {
  id: string;
  project_id: string;
  slug: string;
  display_name: string;
  description: string | null;
  color: string | null;
  kind: TagKind;
  created_at: Date;
}

function toTag(r: RawTag): ContactTag {
  return {
    id: r.id,
    projectId: r.project_id,
    slug: r.slug,
    displayName: r.display_name,
    description: r.description,
    color: r.color,
    kind: r.kind,
    createdAt: r.created_at.toISOString(),
  };
}
