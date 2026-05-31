// Saved replies — the canned-response library agents reach for in the
// conversation pane.
//
// Two operator-facing surfaces:
//   • CRUD over the library
//   • A `lookup` endpoint the conversation pane uses for slash-command
//     auto-complete: type "/ref" → see "/refund", "/refer-friend"
//
// We cache the popularity counter via incrementing `use_count` on render;
// the slash-command picker sorts by it so the most-used replies float.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';

export interface SavedReply {
  id: string;
  title: string;
  shortcut: string;
  body: string;
  channels: string[];
  tags: string[];
  teamId: string | null;
  useCount: number;
  lastUsedAt: string | null;
  createdAt: string;
}

@Injectable()
export class SavedRepliesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  async list(
    tenantId: string,
    projectId: string,
    opts: { search?: string; channel?: string; teamId?: string } = {},
  ): Promise<SavedReply[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawReply[]>(
      `SELECT * FROM saved_replies
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${opts.search ? `AND (title ILIKE $3 OR shortcut ILIKE $3 OR body ILIKE $3)` : ''}
         ${opts.channel ? `AND ($${opts.search ? '4' : '3'} = ANY(channels) OR cardinality(channels) = 0)` : ''}
       ORDER BY use_count DESC, title ASC
       LIMIT 200`,
      tenantId,
      projectId,
      ...(opts.search ? [`%${opts.search}%`] : []),
      ...(opts.channel ? [opts.channel] : []),
    );
    return rows.map(toReply);
  }

  // Auto-complete: returns up to 8 replies whose shortcut starts with the
  // given prefix. Cheap because of the unique index on (projectId, shortcut).
  async lookup(
    tenantId: string,
    projectId: string,
    prefix: string,
    channel?: string,
  ): Promise<SavedReply[]> {
    if (!prefix.startsWith('/')) {
      throw new BadRequestException('shortcut prefix must start with "/"');
    }
    const rows = await this.prisma.$queryRawUnsafe<RawReply[]>(
      `SELECT * FROM saved_replies
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND shortcut ILIKE $3
         ${channel ? `AND ($4 = ANY(channels) OR cardinality(channels) = 0)` : ''}
       ORDER BY use_count DESC, length(shortcut) ASC
       LIMIT 8`,
      tenantId,
      projectId,
      `${prefix}%`,
      ...(channel ? [channel] : []),
    );
    return rows.map(toReply);
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    title: string;
    shortcut: string;
    body: string;
    channels?: string[];
    tags?: string[];
    teamId?: string;
    createdBy: string;
  }): Promise<SavedReply> {
    if (!input.shortcut.startsWith('/') || input.shortcut.length < 2 || input.shortcut.length > 32) {
      throw new BadRequestException('shortcut must start with / and be 2–32 chars');
    }
    if (!/^\/[a-z0-9_-]+$/.test(input.shortcut)) {
      throw new BadRequestException('shortcut may only contain a-z, 0-9, _ and -');
    }
    if (!input.body.trim()) throw new BadRequestException('body is required');
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO saved_replies
          (id, tenant_id, project_id, team_id, title, shortcut, body, channels, tags, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::uuid)`,
        id,
        input.tenantId,
        input.projectId,
        input.teamId ?? null,
        input.title,
        input.shortcut,
        input.body,
        input.channels ?? [],
        input.tags ?? [],
        input.createdBy,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('saved_replies_project_id_shortcut_key') || msg.toLowerCase().includes('unique')) {
        throw new BadRequestException(`shortcut "${input.shortcut}" already exists in this project`);
      }
      throw err;
    }
    return this.get(input.tenantId, input.projectId, id);
  }

  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: Partial<{
      title: string;
      body: string;
      channels: string[];
      tags: string[];
      teamId: string | null;
    }>,
  ): Promise<SavedReply> {
    const existing = await this.get(tenantId, projectId, id);
    // PRE_EDIT snapshot for canned-reply rollback.
    await this.snapshots
      .snapshot({
        tenantId,
        projectId,
        resourceType: 'SAVED_REPLY',
        resourceId: id,
        snapshot: existing as unknown as Record<string, unknown>,
        reason: 'PRE_EDIT',
        notes: 'before saved-reply update',
      })
      .catch(() => undefined);
    await this.prisma.$executeRawUnsafe(
      `UPDATE saved_replies
       SET title = COALESCE($1, title),
           body = COALESCE($2, body),
           channels = COALESCE($3::text[], channels),
           tags = COALESCE($4::text[], tags),
           team_id = $5,
           updated_at = now()
       WHERE id = $6::uuid`,
      patch.title ?? null,
      patch.body ?? null,
      patch.channels ?? null,
      patch.tags ?? null,
      patch.teamId === undefined ? existing.teamId : patch.teamId,
      id,
    );
    return this.get(tenantId, projectId, id);
  }

  async remove(tenantId: string, projectId: string, id: string): Promise<void> {
    await this.get(tenantId, projectId, id);
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM saved_replies WHERE id = $1::uuid`,
      id,
    );
  }

  async recordUse(tenantId: string, projectId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE saved_replies
       SET use_count = use_count + 1, last_used_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id,
      tenantId,
      projectId,
    );
  }

  async get(tenantId: string, projectId: string, id: string): Promise<SavedReply> {
    const rows = await this.prisma.$queryRawUnsafe<RawReply[]>(
      `SELECT * FROM saved_replies
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid LIMIT 1`,
      id,
      tenantId,
      projectId,
    );
    if (!rows[0]) throw new NotFoundException('saved reply not found');
    return toReply(rows[0]);
  }
}

interface RawReply {
  id: string;
  team_id: string | null;
  title: string;
  shortcut: string;
  body: string;
  channels: string[];
  tags: string[];
  use_count: bigint | number;
  last_used_at: Date | null;
  created_at: Date;
}

function toReply(r: RawReply): SavedReply {
  return {
    id: r.id,
    teamId: r.team_id,
    title: r.title,
    shortcut: r.shortcut,
    body: r.body,
    channels: r.channels,
    tags: r.tags,
    useCount: typeof r.use_count === 'bigint' ? Number(r.use_count) : r.use_count,
    lastUsedAt: r.last_used_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
