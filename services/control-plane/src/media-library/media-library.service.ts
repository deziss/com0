// Brand media library — folders, tagged assets, usage tracking.
//
// The uploads module already owns "put bytes in S3, return a signed
// URL". This module is the *catalog*: display name, tags, alt-text,
// folder hierarchy, dimensions for editor validation, and (importantly)
// a reference counter that prevents deletes of assets still used by
// live templates.
//
// Content dedup: SHA-256 unique-index on tenant means re-uploading the
// same logo doesn't double-store. The uploads module returns the
// matching storage_object_id when it sees a duplicate hash.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type MediaKind = 'IMAGE' | 'GIF' | 'VIDEO' | 'AUDIO' | 'DOCUMENT';

export interface MediaFolder {
  id: string;
  tenantId: string;
  parentId: string | null;
  name: string;
  fullPath: string;
  createdAt: string;
}

export interface MediaItem {
  id: string;
  tenantId: string;
  folderId: string | null;
  storageObjectId: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  bytes: number;
  widthPx: number | null;
  heightPx: number | null;
  durationMs: number | null;
  contentSha256: string;
  tags: string[];
  altText: string | null;
  referenceCount: number;
  archived: boolean;
  createdAt: string;
}

export interface MediaReference {
  id: string;
  itemId: string;
  resourceType: string;
  resourceId: string;
  context: string | null;
  createdAt: string;
}

@Injectable()
export class MediaLibraryService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Folders -----------------------------------------------------

  async createFolder(input: {
    tenantId: string;
    parentId?: string;
    name: string;
    createdBy: string;
  }): Promise<MediaFolder> {
    if (!/^[\w\s\-./()]+$/.test(input.name)) {
      throw new BadRequestException('folder name contains invalid characters');
    }
    let fullPath = input.name;
    if (input.parentId) {
      const [parent] = await this.prisma.$queryRawUnsafe<{ full_path: string }[]>(
        `SELECT full_path FROM media_library_folders
         WHERE id = $1::uuid AND tenant_id = $2::uuid`,
        input.parentId,
        input.tenantId,
      );
      if (!parent) throw new NotFoundException('parent folder not found');
      fullPath = `${parent.full_path}/${input.name}`;
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO media_library_folders (id, tenant_id, parent_id, name, full_path, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid)`,
        id,
        input.tenantId,
        input.parentId ?? null,
        input.name,
        fullPath,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException(`folder "${fullPath}" already exists`);
      }
      throw err;
    }
    return (await this.getFolder({ tenantId: input.tenantId, id }))!;
  }

  async listFolders(tenantId: string): Promise<MediaFolder[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawFolder[]>(
      `SELECT * FROM media_library_folders WHERE tenant_id = $1::uuid ORDER BY full_path`,
      tenantId,
    );
    return rows.map(toFolder);
  }

  async getFolder(input: { tenantId: string; id: string }): Promise<MediaFolder | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawFolder[]>(
      `SELECT * FROM media_library_folders WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toFolder(row) : null;
  }

  // ---------- Items -------------------------------------------------------

  async registerItem(input: {
    tenantId: string;
    folderId?: string;
    storageObjectId: string;
    name: string;
    kind: MediaKind;
    mimeType: string;
    bytes: number;
    widthPx?: number;
    heightPx?: number;
    durationMs?: number;
    contentSha256: string;
    tags?: string[];
    altText?: string;
    createdBy: string;
  }): Promise<MediaItem> {
    if (!/^[a-f0-9]{64}$/.test(input.contentSha256)) {
      throw new BadRequestException('contentSha256 must be 64 hex chars');
    }
    // If an unarchived item with the same content already exists, return
    // it instead of re-inserting — dedup at the catalog level too.
    const [existing] = await this.prisma.$queryRawUnsafe<RawItem[]>(
      `SELECT * FROM media_library_items
       WHERE tenant_id = $1::uuid AND content_sha256 = $2 AND archived = FALSE`,
      input.tenantId,
      input.contentSha256,
    );
    if (existing) return toItem(existing);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO media_library_items
         (id, tenant_id, folder_id, storage_object_id, name, kind, mime_type,
          bytes, width_px, height_px, duration_ms, content_sha256, tags,
          alt_text, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
               $8, $9, $10, $11, $12,
               COALESCE($13::text[], ARRAY[]::TEXT[]),
               $14, $15::uuid)`,
      id,
      input.tenantId,
      input.folderId ?? null,
      input.storageObjectId,
      input.name,
      input.kind,
      input.mimeType,
      input.bytes,
      input.widthPx ?? null,
      input.heightPx ?? null,
      input.durationMs ?? null,
      input.contentSha256,
      input.tags,
      input.altText ?? null,
      input.createdBy,
    );
    return (await this.getItem({ tenantId: input.tenantId, id }))!;
  }

  async listItems(input: {
    tenantId: string;
    folderId?: string | null;
    tag?: string;
    kind?: MediaKind;
    includeArchived?: boolean;
  }): Promise<MediaItem[]> {
    const params: unknown[] = [input.tenantId];
    const clauses: string[] = [];
    if (input.folderId !== undefined) {
      if (input.folderId === null) {
        clauses.push(`AND folder_id IS NULL`);
      } else {
        params.push(input.folderId);
        clauses.push(`AND folder_id = $${params.length}::uuid`);
      }
    }
    if (input.tag) {
      params.push(input.tag);
      clauses.push(`AND $${params.length} = ANY(tags)`);
    }
    if (input.kind) {
      params.push(input.kind);
      clauses.push(`AND kind = $${params.length}`);
    }
    if (!input.includeArchived) clauses.push(`AND archived = FALSE`);
    const rows = await this.prisma.$queryRawUnsafe<RawItem[]>(
      `SELECT * FROM media_library_items
       WHERE tenant_id = $1::uuid ${clauses.join(' ')}
       ORDER BY created_at DESC
       LIMIT 500`,
      ...params,
    );
    return rows.map(toItem);
  }

  async getItem(input: { tenantId: string; id: string }): Promise<MediaItem | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawItem[]>(
      `SELECT * FROM media_library_items WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toItem(row) : null;
  }

  async retag(input: { tenantId: string; id: string; tags: string[] }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE media_library_items
       SET tags = $3::text[], updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.tags,
    );
    if (result === 0) throw new NotFoundException('item not found');
  }

  async archive(input: { tenantId: string; id: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE media_library_items
       SET archived = TRUE, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND reference_count = 0`,
      input.id,
      input.tenantId,
    );
    if (result === 0) {
      // Either not found or still referenced. Disambiguate.
      const item = await this.getItem(input);
      if (!item) throw new NotFoundException('item not found');
      if (item.referenceCount > 0) {
        throw new ConflictException(
          `item is still referenced by ${item.referenceCount} resource(s)`,
        );
      }
      throw new NotFoundException('item not found');
    }
  }

  // ---------- References --------------------------------------------------

  async addReference(input: {
    tenantId: string;
    itemId: string;
    resourceType: string;
    resourceId: string;
    context?: string;
  }): Promise<MediaReference> {
    type Row = { id: string };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO media_library_references
         (item_id, resource_type, resource_id, context)
       VALUES ($1::uuid, $2, $3::uuid, $4)
       ON CONFLICT (item_id, resource_type, resource_id, context) DO NOTHING
       RETURNING id`,
      input.itemId,
      input.resourceType,
      input.resourceId,
      input.context ?? null,
    );
    if (row) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE media_library_items
         SET reference_count = reference_count + 1, updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid`,
        input.itemId,
        input.tenantId,
      );
    }
    const [refRow] = await this.prisma.$queryRawUnsafe<RawReference[]>(
      `SELECT * FROM media_library_references
       WHERE item_id = $1::uuid AND resource_type = $2 AND resource_id = $3::uuid
         AND COALESCE(context, '') = COALESCE($4, '')`,
      input.itemId,
      input.resourceType,
      input.resourceId,
      input.context ?? null,
    );
    return toReference(refRow);
  }

  async removeReference(input: {
    tenantId: string;
    itemId: string;
    resourceType: string;
    resourceId: string;
    context?: string;
  }): Promise<void> {
    const removed = await this.prisma.$executeRawUnsafe(
      `DELETE FROM media_library_references
       WHERE item_id = $1::uuid AND resource_type = $2 AND resource_id = $3::uuid
         AND COALESCE(context, '') = COALESCE($4, '')`,
      input.itemId,
      input.resourceType,
      input.resourceId,
      input.context ?? null,
    );
    if (removed > 0) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE media_library_items
         SET reference_count = GREATEST(0, reference_count - 1), updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid`,
        input.itemId,
        input.tenantId,
      );
    }
  }

  async referencesForItem(input: {
    tenantId: string;
    itemId: string;
  }): Promise<MediaReference[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawReference[]>(
      `SELECT r.*
       FROM media_library_references r
       JOIN media_library_items i ON r.item_id = i.id
       WHERE i.id = $1::uuid AND i.tenant_id = $2::uuid
       ORDER BY r.created_at DESC`,
      input.itemId,
      input.tenantId,
    );
    return rows.map(toReference);
  }
}

interface RawFolder {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  name: string;
  full_path: string;
  created_at: Date;
}

interface RawItem {
  id: string;
  tenant_id: string;
  folder_id: string | null;
  storage_object_id: string;
  name: string;
  kind: MediaKind;
  mime_type: string;
  bytes: bigint | number;
  width_px: number | null;
  height_px: number | null;
  duration_ms: number | null;
  content_sha256: string;
  tags: string[];
  alt_text: string | null;
  reference_count: number;
  archived: boolean;
  created_at: Date;
}

interface RawReference {
  id: string;
  item_id: string;
  resource_type: string;
  resource_id: string;
  context: string | null;
  created_at: Date;
}

function toFolder(r: RawFolder): MediaFolder {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    parentId: r.parent_id,
    name: r.name,
    fullPath: r.full_path,
    createdAt: r.created_at.toISOString(),
  };
}

function toItem(r: RawItem): MediaItem {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    folderId: r.folder_id,
    storageObjectId: r.storage_object_id,
    name: r.name,
    kind: r.kind,
    mimeType: r.mime_type,
    bytes: Number(r.bytes),
    widthPx: r.width_px,
    heightPx: r.height_px,
    durationMs: r.duration_ms,
    contentSha256: r.content_sha256,
    tags: r.tags,
    altText: r.alt_text,
    referenceCount: r.reference_count,
    archived: r.archived,
    createdAt: r.created_at.toISOString(),
  };
}

function toReference(r: RawReference): MediaReference {
  return {
    id: r.id,
    itemId: r.item_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    context: r.context,
    createdAt: r.created_at.toISOString(),
  };
}
