import { ConflictException, Injectable } from '@nestjs/common';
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

interface MessageRow {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  direction: string;
  status: string;
  idempotency_key: string | null;
  contact_id: string | null;
  payload_json: unknown;
  rendered_json: unknown;
  to_identifier: string;
  from_identifier: string | null;
  scheduled_for: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class MessageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplateService,
  ) {}

  async enqueue(input: SendMessageInput): Promise<MessageRow> {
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
      // Single-round-trip atomic write: message + outbox + initial event via CTE.
      const [row] = await this.prisma.$queryRawUnsafe<MessageRow[]>(
        `WITH msg AS (
           INSERT INTO messages
             (tenant_id, project_id, channel, direction, status,
              idempotency_key, contact_id, payload_json, rendered_json,
              to_identifier, from_identifier, scheduled_for)
           VALUES ($1,$2,$3,'OUTBOUND',$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11)
           RETURNING *
         ),
         outbox AS (
           INSERT INTO outbox_records (aggregate, aggregate_id, topic, payload_json)
           SELECT 'message', id, $12,
                  jsonb_build_object(
                    'messageId',   id,
                    'tenantId',    tenant_id,
                    'projectId',   project_id,
                    'channel',     channel,
                    'scheduledFor', scheduled_for
                  )
           FROM msg
         ),
         evt AS (
           INSERT INTO message_events (message_id, kind, source)
           SELECT id, 'QUEUED', 'control-plane' FROM msg
         )
         SELECT * FROM msg`,
        input.tenantId,
        input.projectId,
        input.channel,
        status,
        input.idempotencyKey ?? null,
        input.contactId ?? null,
        JSON.stringify(input.body ?? {}),
        renderedJson,
        input.to,
        input.from ?? null,
        input.scheduledFor ?? null,
        queue,
      );
      return row;
    } catch (e: any) {
      // Postgres unique_violation (23505) on idempotency_key — return the
      // existing message so the response is indistinguishable from the first call.
      if (e?.code === '23505') {
        const [existing] = await this.prisma.$queryRawUnsafe<MessageRow[]>(
          `SELECT * FROM messages
           WHERE project_id = $1 AND idempotency_key = $2`,
          input.projectId,
          input.idempotencyKey,
        );
        if (existing) return existing;
        throw new ConflictException('idempotency conflict');
      }
      throw e;
    }
  }
}
