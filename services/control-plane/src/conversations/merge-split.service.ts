// Conversation merge / split.
//
// Two operator tools:
//
//   • merge — fold conversation B into conversation A. Reassign every
//     message + note + assignment row to A, then mark B as ARCHIVED
//     with a metadata pointer to A.
//
//   • split — pull a contiguous range of messages off conversation A
//     into a fresh conversation.
//
// Message-conversation link lives in the `conversation_messages` junction
// table (not a foreign key on `messages` itself). All reassignments
// update that junction table.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { HipaaService } from '../common/hipaa.service.js';

export interface MergeResult {
  primary: { id: string; messageCount: number };
  archived: { id: string; redirectsTo: string };
}

export interface SplitResult {
  primary: { id: string; messageCount: number };
  newConversation: { id: string; messageCount: number };
}

interface ConvRow {
  id: string;
  contact_id: string | null;
  channel: string;
  status: string;
  metadata_json: unknown;
}

@Injectable()
export class ConversationMergeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hipaa: HipaaService,
  ) {}

  // ---------- Merge ------------------------------------------------------

  async merge(input: {
    tenantId: string;
    projectId: string;
    primaryId: string;
    secondaryId: string;
    actorId: string;
  }): Promise<MergeResult> {
    if (input.primaryId === input.secondaryId) {
      throw new BadRequestException('cannot merge a conversation into itself');
    }

    const [primary, secondary] = await Promise.all([
      this.prisma.$queryRawUnsafe<ConvRow[]>(
        `SELECT id, contact_id, primary_channel AS channel, state AS status, metadata_json FROM conversations
         WHERE id = $1 AND tenant_id = $2 AND project_id = $3 LIMIT 1`,
        input.primaryId, input.tenantId, input.projectId,
      ).then((rows) => rows[0] ?? null),
      this.prisma.$queryRawUnsafe<ConvRow[]>(
        `SELECT id, contact_id, primary_channel AS channel, state AS status, metadata_json FROM conversations
         WHERE id = $1 AND tenant_id = $2 AND project_id = $3 LIMIT 1`,
        input.secondaryId, input.tenantId, input.projectId,
      ).then((rows) => rows[0] ?? null),
    ]);
    if (!primary) throw new NotFoundException('primary conversation not found');
    if (!secondary) throw new NotFoundException('secondary conversation not found');

    if (primary.contact_id && secondary.contact_id && primary.contact_id !== secondary.contact_id) {
      throw new BadRequestException(
        'conversations belong to different contacts; merge contacts first',
      );
    }

    const rowHash = crypto
      .createHash('sha256')
      .update(`merge:${input.primaryId}:${input.secondaryId}`)
      .digest('hex');

    await this.hipaa.withSchema(input.tenantId, async (tx) => {
      // Reassign messages in junction table.
      await tx.$executeRawUnsafe(
        `UPDATE conversation_messages SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      );
      // Notes.
      await tx.$executeRawUnsafe(
        `UPDATE conversation_notes SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      );
      // SLA breach rows.
      await tx.$executeRawUnsafe(
        `UPDATE conversation_sla_breaches SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      );
      // Agent assignment rows.
      await tx.$executeRawUnsafe(
        `UPDATE agent_conversation_assignments SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      );
      // Archive the secondary + record redirect.
      await tx.$executeRawUnsafe(
        `UPDATE conversations
         SET state = 'ARCHIVED',
             metadata_json = jsonb_set(COALESCE(metadata_json, '{}'::jsonb),
                                       '{merge}', $1::jsonb, true),
             updated_at = now()
         WHERE id = $2::uuid`,
        JSON.stringify({
          mergedIntoId: input.primaryId,
          mergedAt: new Date().toISOString(),
          mergedBy: input.actorId,
        }),
        input.secondaryId,
      );
      // Audit row (non-chained hash; AuditService handles the chain for API-path events).
      await tx.$executeRawUnsafe(
        `INSERT INTO audit_events
           (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
            outcome, metadata_json, prev_hash, row_hash, occurred_at)
         VALUES ($1,'USER',$2,'conversation.merge','Conversation',$3,
                 'SUCCESS',$4::jsonb,NULL,$5,now())`,
        input.tenantId,
        input.actorId,
        input.primaryId,
        JSON.stringify({ primaryId: input.primaryId, secondaryId: input.secondaryId }),
        rowHash,
      );
    });

    const [{ count }] = await this.prisma.$queryRawUnsafe<[{ count: string }]>(
      `SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = $1`,
      input.primaryId,
    );
    return {
      primary: { id: input.primaryId, messageCount: Number(count) },
      archived: { id: input.secondaryId, redirectsTo: input.primaryId },
    };
  }

  // ---------- Split ------------------------------------------------------

  async split(input: {
    tenantId: string;
    projectId: string;
    sourceId: string;
    messageIds: string[];
    newName?: string;
    actorId: string;
  }): Promise<SplitResult> {
    if (input.messageIds.length === 0) {
      throw new BadRequestException('split requires at least one messageId');
    }

    const [source] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT id, contact_id, primary_channel AS channel, state AS status, metadata_json FROM conversations
       WHERE id = $1 AND tenant_id = $2 AND project_id = $3 LIMIT 1`,
      input.sourceId, input.tenantId, input.projectId,
    );
    if (!source) throw new NotFoundException('source conversation not found');

    // Validate all message_ids belong to the source conversation.
    const owned = await this.prisma.$queryRawUnsafe<{ message_id: string }[]>(
      `SELECT message_id FROM conversation_messages
       WHERE message_id = ANY($1::uuid[]) AND conversation_id = $2::uuid`,
      input.messageIds,
      input.sourceId,
    );
    if (owned.length !== input.messageIds.length) {
      throw new BadRequestException(
        'some messageIds do not belong to the source conversation',
      );
    }

    const newId = crypto.randomUUID();
    const rowHash = crypto
      .createHash('sha256')
      .update(`split:${input.sourceId}:${newId}`)
      .digest('hex');
    const metaJson = JSON.stringify({
      splitFrom: { sourceId: input.sourceId, splitAt: new Date().toISOString() },
      ...(input.newName ? { name: input.newName } : {}),
    });

    await this.hipaa.withSchema(input.tenantId, async (tx) => {
      // Create new conversation.
      await tx.$executeRawUnsafe(
        `INSERT INTO conversations
           (id, tenant_id, project_id, contact_id, primary_channel, state, metadata_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'OPEN', $6::jsonb)`,
        newId,
        input.tenantId,
        input.projectId,
        source.contact_id,
        source.channel,
        metaJson,
      );
      // Reassign messages in junction table.
      await tx.$executeRawUnsafe(
        `UPDATE conversation_messages
         SET conversation_id = $1::uuid
         WHERE message_id = ANY($2::uuid[]) AND conversation_id = $3::uuid`,
        newId,
        input.messageIds,
        input.sourceId,
      );
      // Audit row.
      await tx.$executeRawUnsafe(
        `INSERT INTO audit_events
           (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
            outcome, metadata_json, prev_hash, row_hash, occurred_at)
         VALUES ($1,'USER',$2,'conversation.split','Conversation',$3,
                 'SUCCESS',$4::jsonb,NULL,$5,now())`,
        input.tenantId,
        input.actorId,
        input.sourceId,
        JSON.stringify({
          sourceId: input.sourceId,
          newConversationId: newId,
          messageCount: input.messageIds.length,
        }),
        rowHash,
      );
    });

    const [[primary], [newConv]] = await Promise.all([
      this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = $1`,
        input.sourceId,
      ),
      this.prisma.$queryRawUnsafe<[{ count: string }]>(
        `SELECT COUNT(*) AS count FROM conversation_messages WHERE conversation_id = $1`,
        newId,
      ),
    ]);
    return {
      primary: { id: input.sourceId, messageCount: Number(primary!.count) },
      newConversation: { id: newId, messageCount: Number(newConv!.count) },
    };
  }
}
