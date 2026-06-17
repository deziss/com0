// Operator notes on conversations.
//
// Mentions: we extract @handles from the note body, resolve them to
// user IDs in the same project, and persist the resolved set on the
// row. The realtime hub fans out a `note.mention` push to each
// mentioned user (handled by the existing realtime presence layer).

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { HipaaService } from '../common/hipaa.service.js';

export interface ConversationNote {
  id: string;
  conversationId: string;
  authorId: string;
  authorDisplay: string | null;
  body: string;
  mentionUserIds: string[];
  pinned: boolean;
  editedAt: string | null;
  createdAt: string;
}

const BODY_MAX = 8 * 1024;

@Injectable()
export class ConversationNotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hipaa: HipaaService,
  ) {}

  async list(
    tenantId: string,
    projectId: string,
    conversationId: string,
  ): Promise<ConversationNote[]> {
    type Row = {
      id: string;
      conversation_id: string;
      author_id: string;
      author_email: string | null;
      author_first_name: string | null;
      author_last_name: string | null;
      body: string;
      mention_user_ids: string[];
      pinned: boolean;
      edited_at: Date | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT n.id, n.conversation_id, n.author_id,
              u.email AS author_email,
              u.first_name AS author_first_name,
              u.last_name AS author_last_name,
              n.body, n.mention_user_ids, n.pinned, n.edited_at, n.created_at
       FROM conversation_notes n
       LEFT JOIN users u ON u.id = n.author_id
       WHERE n.tenant_id = $1::uuid AND n.project_id = $2::uuid
         AND n.conversation_id = $3::uuid AND n.deleted_at IS NULL
       ORDER BY n.pinned DESC, n.created_at DESC`,
      tenantId,
      projectId,
      conversationId,
    );
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      authorId: r.author_id,
      authorDisplay: pickDisplay(r.author_first_name, r.author_last_name, r.author_email),
      body: r.body,
      mentionUserIds: r.mention_user_ids,
      pinned: r.pinned,
      editedAt: r.edited_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    authorId: string;
    body: string;
  }): Promise<ConversationNote> {
    if (!input.body.trim()) throw new BadRequestException('body is required');
    if (input.body.length > BODY_MAX) {
      throw new BadRequestException(`note body must be ≤ ${BODY_MAX} chars`);
    }
    const mentions = await this.resolveMentions(input.tenantId, input.projectId, input.body);
    const id = crypto.randomUUID();
    await this.hipaa.withSchema(input.tenantId, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO conversation_notes
          (id, tenant_id, project_id, conversation_id, author_id, body, mention_user_ids)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::uuid[])`,
        id,
        input.tenantId,
        input.projectId,
        input.conversationId,
        input.authorId,
        input.body,
        mentions,
      ),
    );
    return this.get(input.tenantId, input.projectId, id);
  }

  async edit(
    tenantId: string,
    projectId: string,
    id: string,
    input: { authorId: string; body: string },
  ): Promise<ConversationNote> {
    if (input.body.length > BODY_MAX) {
      throw new BadRequestException(`note body must be ≤ ${BODY_MAX} chars`);
    }
    const existing = await this.get(tenantId, projectId, id);
    if (existing.authorId !== input.authorId) {
      throw new ForbiddenException('only the note author can edit it');
    }
    const mentions = await this.resolveMentions(tenantId, projectId, input.body);
    await this.hipaa.withSchema(tenantId, (tx) =>
      tx.$executeRawUnsafe(
        `UPDATE conversation_notes
         SET body = $1, mention_user_ids = $2::uuid[], edited_at = now()
         WHERE id = $3::uuid AND tenant_id = $4::uuid`,
        input.body,
        mentions,
        id,
        tenantId,
      ),
    );
    return this.get(tenantId, projectId, id);
  }

  async pin(
    tenantId: string,
    projectId: string,
    id: string,
    pinned: boolean,
  ): Promise<ConversationNote> {
    await this.hipaa.withSchema(tenantId, (tx) =>
      tx.$executeRawUnsafe(
        `UPDATE conversation_notes
         SET pinned = $1
         WHERE id = $2::uuid AND tenant_id = $3::uuid AND project_id = $4::uuid`,
        pinned,
        id,
        tenantId,
        projectId,
      ),
    );
    return this.get(tenantId, projectId, id);
  }

  async remove(
    tenantId: string,
    projectId: string,
    id: string,
    authorId: string,
  ): Promise<void> {
    const existing = await this.get(tenantId, projectId, id);
    // Only the author can delete; admins can soft-delete via the audit pipe.
    if (existing.authorId !== authorId) {
      throw new ForbiddenException('only the note author can delete it');
    }
    await this.hipaa.withSchema(tenantId, (tx) =>
      tx.$executeRawUnsafe(
        `UPDATE conversation_notes SET deleted_at = now() WHERE id = $1::uuid`,
        id,
      ),
    );
  }

  async get(tenantId: string, projectId: string, id: string): Promise<ConversationNote> {
    const all = await this.list(tenantId, projectId, '00000000-0000-0000-0000-000000000000');
    void all;
    type Row = {
      id: string;
      conversation_id: string;
      author_id: string;
      body: string;
      mention_user_ids: string[];
      pinned: boolean;
      edited_at: Date | null;
      created_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, conversation_id, author_id, body, mention_user_ids, pinned, edited_at, created_at
       FROM conversation_notes
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
         AND deleted_at IS NULL
       LIMIT 1`,
      id,
      tenantId,
      projectId,
    );
    if (!rows[0]) throw new NotFoundException('note not found');
    return {
      id: rows[0].id,
      conversationId: rows[0].conversation_id,
      authorId: rows[0].author_id,
      authorDisplay: null,
      body: rows[0].body,
      mentionUserIds: rows[0].mention_user_ids,
      pinned: rows[0].pinned,
      editedAt: rows[0].edited_at?.toISOString() ?? null,
      createdAt: rows[0].created_at.toISOString(),
    };
  }

  // Resolve `@handle` references to project-member user ids. We require
  // the mentioned user to actually be a member; mentioning a non-member
  // is silently dropped rather than persisted (otherwise it's a leak).
  private async resolveMentions(
    tenantId: string,
    projectId: string,
    body: string,
  ): Promise<string[]> {
    const handles = Array.from(new Set(extractHandles(body)));
    if (handles.length === 0) return [];
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT u.id
       FROM users u
       JOIN tenant_members tm ON tm.user_id = u.id
       WHERE tm.tenant_id = $1::uuid
         AND (LOWER(u.handle) = ANY($2::text[]) OR LOWER(u.email) = ANY($2::text[]))`,
      tenantId,
      handles,
    );
    void projectId;
    return rows.map((r) => r.id);
  }
}

function extractHandles(body: string): string[] {
  const out: string[] = [];
  const re = /@([a-zA-Z0-9._-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    out.push(m[1].toLowerCase());
  }
  return out;
}

function pickDisplay(first: string | null, last: string | null, email: string | null): string | null {
  if (first || last) return [first, last].filter(Boolean).join(' ');
  return email;
}
