// Conversation merge / split.
//
// Two operator tools:
//
//   • merge — fold conversation B into conversation A. Reassign every
//     message + note + attachment + assignment row to A, then mark B
//     as ARCHIVED with a metadata pointer to A. Customers see one
//     thread instead of two duplicates (common when a customer emails
//     and then SMS-replies before the dispatcher has correlated).
//
//   • split — pull a contiguous range of messages off conversation A
//     into a fresh conversation. Used when a customer asks an unrelated
//     question mid-thread; the operator splits to keep CSAT and
//     routing focused.
//
// Both operations preserve the audit trail. The original conversation
// row in `merge` is *not* deleted — it stays as a redirect so links to
// the old id keep working.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface MergeResult {
  primary: { id: string; messageCount: number };
  archived: { id: string; redirectsTo: string };
}

export interface SplitResult {
  primary: { id: string; messageCount: number };
  newConversation: { id: string; messageCount: number };
}

@Injectable()
export class ConversationMergeService {
  constructor(private readonly prisma: PrismaService) {}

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
      this.prisma.conversation.findFirst({
        where: { id: input.primaryId, tenantId: input.tenantId, projectId: input.projectId },
      }),
      this.prisma.conversation.findFirst({
        where: { id: input.secondaryId, tenantId: input.tenantId, projectId: input.projectId },
      }),
    ]);
    if (!primary) throw new NotFoundException('primary conversation not found');
    if (!secondary) throw new NotFoundException('secondary conversation not found');

    if (primary.contactId && secondary.contactId && primary.contactId !== secondary.contactId) {
      // We could merge across contacts, but it almost always means the
      // operator picked the wrong row. Surface the error rather than
      // silently combining two customers' threads.
      throw new BadRequestException(
        'conversations belong to different contacts; merge contacts first',
      );
    }

    // Move every reference. We do this in one transaction so a partial
    // merge can't leave dangling rows.
    await this.prisma.$transaction([
      // Messages.
      this.prisma.$executeRawUnsafe(
        `UPDATE messages SET "conversationId" = $1::uuid WHERE "conversationId" = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      ),
      // Notes.
      this.prisma.$executeRawUnsafe(
        `UPDATE conversation_notes SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      ),
      // SLA breach rows.
      this.prisma.$executeRawUnsafe(
        `UPDATE conversation_sla_breaches SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      ),
      // Agent assignment rows.
      this.prisma.$executeRawUnsafe(
        `UPDATE agent_conversation_assignments SET conversation_id = $1::uuid WHERE conversation_id = $2::uuid`,
        input.primaryId,
        input.secondaryId,
      ),
      // Mark the secondary as archived + record the redirect target.
      this.prisma.$executeRawUnsafe(
        `UPDATE conversations
         SET state = 'ARCHIVED',
             "metadataJson" = jsonb_set(COALESCE("metadataJson", '{}'::jsonb),
                                        '{merge}',
                                        $1::jsonb,
                                        true)
         WHERE id = $2::uuid`,
        JSON.stringify({
          mergedIntoId: input.primaryId,
          mergedAt: new Date().toISOString(),
          mergedBy: input.actorId,
        }),
        input.secondaryId,
      ),
      // Audit.
      this.prisma.auditEvent.create({
        data: {
          tenantId: input.tenantId,
          actorId: input.actorId,
          actorKind: 'USER',
          action: 'conversation.merge',
          resourceType: 'Conversation',
          resourceId: input.primaryId,
          metadataJson: {
            primaryId: input.primaryId,
            secondaryId: input.secondaryId,
          } as never,
          rowHash: crypto
            .createHash('sha256')
            .update(`merge:${input.primaryId}:${input.secondaryId}`)
            .digest('hex'),
        } as never,
      }),
    ]);

    const messageCount = await this.prisma.message.count({
      where: { conversationId: input.primaryId },
    });
    return {
      primary: { id: input.primaryId, messageCount },
      archived: { id: input.secondaryId, redirectsTo: input.primaryId },
    };
  }

  // ---------- Split ------------------------------------------------------

  // Pull `messageIds` (in order) off `sourceId` and into a fresh
  // conversation. Validates that every message id actually belongs to
  // the source so an operator can't accidentally yank messages from a
  // different thread.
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
    const source = await this.prisma.conversation.findFirst({
      where: { id: input.sourceId, tenantId: input.tenantId, projectId: input.projectId },
    });
    if (!source) throw new NotFoundException('source conversation not found');

    const messages = await this.prisma.message.findMany({
      where: { id: { in: input.messageIds }, conversationId: input.sourceId },
      select: { id: true, primaryChannel: source.primaryChannel ? undefined : undefined },
    } as never);
    if (messages.length !== input.messageIds.length) {
      throw new BadRequestException(
        'some messageIds do not belong to the source conversation',
      );
    }

    const newId = crypto.randomUUID();
    await this.prisma.$transaction([
      this.prisma.conversation.create({
        data: {
          id: newId,
          tenantId: input.tenantId,
          projectId: input.projectId,
          contactId: source.contactId,
          primaryChannel: source.primaryChannel,
          state: 'OPEN' as never,
          metadataJson: {
            splitFrom: { sourceId: input.sourceId, splitAt: new Date().toISOString() },
            ...(input.newName ? { name: input.newName } : {}),
          } as never,
        } as never,
      }),
      this.prisma.$executeRawUnsafe(
        `UPDATE messages SET "conversationId" = $1::uuid
         WHERE id = ANY($2::uuid[]) AND "conversationId" = $3::uuid`,
        newId,
        input.messageIds,
        input.sourceId,
      ),
      this.prisma.auditEvent.create({
        data: {
          tenantId: input.tenantId,
          actorId: input.actorId,
          actorKind: 'USER',
          action: 'conversation.split',
          resourceType: 'Conversation',
          resourceId: input.sourceId,
          metadataJson: {
            sourceId: input.sourceId,
            newConversationId: newId,
            messageCount: input.messageIds.length,
          } as never,
          rowHash: crypto
            .createHash('sha256')
            .update(`split:${input.sourceId}:${newId}`)
            .digest('hex'),
        } as never,
      }),
    ]);

    const [primaryCount, newCount] = await Promise.all([
      this.prisma.message.count({ where: { conversationId: input.sourceId } }),
      this.prisma.message.count({ where: { conversationId: newId } }),
    ]);
    return {
      primary: { id: input.sourceId, messageCount: primaryCount },
      newConversation: { id: newId, messageCount: newCount },
    };
  }
}
