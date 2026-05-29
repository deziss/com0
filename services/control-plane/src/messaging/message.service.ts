import { ConflictException, Injectable } from '@nestjs/common';
import type { Message } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';
import { TemplateService } from '../templates/template.service.js';

export interface SendMessageInput {
  tenantId: string;
  projectId: string;
  channel: string;
  to: string;
  from?: string;
  templateId?: string;
  templateVariables?: Record<string, unknown>;
  body?: Record<string, unknown>;
  scheduledFor?: Date;
  idempotencyKey?: string;
  contactId?: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class MessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplateService,
  ) {}

  async enqueue(input: SendMessageInput): Promise<Message> {
    const status = input.scheduledFor && input.scheduledFor > new Date()
      ? 'SCHEDULED'
      : 'QUEUED';

    // Render template synchronously — any rendering error surfaces to the caller
    // before the message is written, keeping the outbox clean.
    let renderedJson: string | null = null;
    if (input.templateId) {
      const rendered = await this.templates.render({
        templateId: input.templateId,
        channel: input.channel,
        variables: input.templateVariables ?? {},
      });
      renderedJson = JSON.stringify(rendered);
    }

    const queue = `com0.dispatch.${input.channel.toLowerCase()}`;

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        // 1. Insert message
        const msg = await tx.message.create({
          data: {
            tenantId: input.tenantId,
            projectId: input.projectId,
            channel: input.channel as any,
            direction: 'OUTBOUND',
            status: status as any,
            idempotencyKey: input.idempotencyKey ?? null,
            contactId: input.contactId ?? null,
            payloadJson: (input.body ?? {}) as any,
            renderedJson: renderedJson ? JSON.parse(renderedJson) : null,
            toIdentifier: input.to,
            fromIdentifier: input.from ?? null,
            scheduledFor: input.scheduledFor ?? null,
          },
        });

        // 2. Insert outbox record
        await tx.outboxRecord.create({
          data: {
            aggregate: 'message',
            aggregateId: msg.id,
            topic: queue,
            payloadJson: {
              messageId: msg.id,
              tenantId: msg.tenantId,
              projectId: msg.projectId,
              channel: msg.channel,
              scheduledFor: msg.scheduledFor,
            } as any,
          },
        });

        // 3. Insert message event
        await tx.messageEvent.create({
          data: {
            messageId: msg.id,
            kind: 'ENQUEUED',
            source: 'control-plane',
          },
        });

        return msg;
      });
      return row;
    } catch (e: any) {
      // Prisma unique constraint violation code is P2002
      if (e?.code === 'P2002') {
        const existing = await this.prisma.message.findFirst({
          where: {
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
          },
        });
        if (existing) return existing;
        throw new ConflictException('idempotency conflict');
      }
      throw e;
    }
  }
}
