import { Injectable, ConflictException } from '@nestjs/common';
import type { ChannelKind, MessageStatus } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';
import { TemplateService } from '../templates/template.service.js';

export interface SendMessageInput {
  tenantId: string;
  projectId: string;
  channel: ChannelKind;
  to: string;
  from?: string;
  templateId?: string;
  templateVariables?: Record<string, unknown>;
  body?: Record<string, unknown>;            // raw payload when no template
  scheduledFor?: Date;
  idempotencyKey?: string;
  contactId?: string;
  metadata?: Record<string, unknown>;
}

/**
 * MessageService is the single entry point for queuing an outbound message.
 * It writes the Message + an OutboxRecord in the same transaction so that
 * publish-to-RabbitMQ is guaranteed at-least-once even if the API crashes.
 */
@Injectable()
export class MessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplateService,
  ) {}

  async enqueue(input: SendMessageInput) {
    const status: MessageStatus = input.scheduledFor && input.scheduledFor > new Date()
      ? 'SCHEDULED'
      : 'QUEUED';

    // Render the template up-front so the dispatcher has a baked payload and
    // any rendering error is surfaced synchronously to the API caller.
    let renderedJson: object | null = null;
    if (input.templateId) {
      renderedJson = (await this.templates.render({
        templateId: input.templateId,
        channel: input.channel as string,
        variables: input.templateVariables ?? {},
      })) as unknown as object;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const message = await tx.message.create({
          data: {
            tenantId: input.tenantId,
            projectId: input.projectId,
            channel: input.channel,
            direction: 'OUTBOUND',
            status,
            idempotencyKey: input.idempotencyKey ?? null,
            contactId: input.contactId ?? null,
            payloadJson: (input.body ?? {}) as object,
            renderedJson: renderedJson ?? undefined,
            toIdentifier: input.to,
            fromIdentifier: input.from ?? null,
            scheduledFor: input.scheduledFor ?? null,
          },
        });

        // Outbox publish — drained by OutboxPublisher → RabbitMQ + Kafka.
        const queue = `com0.dispatch.${input.channel.toLowerCase()}`;
        await tx.outboxRecord.create({
          data: {
            aggregate: 'message',
            aggregateId: message.id,
            topic: queue,
            payloadJson: {
              messageId: message.id,
              tenantId: message.tenantId,
              projectId: message.projectId,
              channel: message.channel,
              scheduledFor: message.scheduledFor?.toISOString(),
            },
          },
        });

        await tx.messageEvent.create({
          data: {
            messageId: message.id,
            kind: 'CREATED',
            source: 'control-plane',
            detailsJson: { idempotencyKey: input.idempotencyKey ?? null },
          },
        });

        return message;
      });
    } catch (e) {
      const err = e as { code?: string; meta?: { target?: string[] } };
      if (err.code === 'P2002' && err.meta?.target?.includes('idempotencyKey')) {
        // Duplicate — return the existing message.
        const existing = await this.prisma.message.findFirst({
          where: { projectId: input.projectId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
        throw new ConflictException('idempotency conflict');
      }
      throw e;
    }
  }
}
