import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const VALID_CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'IN_APP', 'RCS', 'VOICE'] as const;

@Injectable()
export class ScheduledMessagesService {
  constructor(private readonly prisma: PrismaService) {}

  // ── CRUD ──────────────────────────────────────────────────────────────────

  async list(projectId: string, opts: {
    status?: string; channel?: string; from?: Date; limit?: number; offset?: number;
  } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, channel, to_address, contact_id, template_id,
              send_at, timezone, status, recurrence_rule, next_send_at,
              max_occurrences, sent_count, created_by, created_at
         FROM scheduled_messages
        WHERE project_id = $1
          AND ($2::text IS NULL OR status = $2)
          AND ($3::text IS NULL OR channel = $3)
          AND ($4::timestamptz IS NULL OR send_at >= $4)
        ORDER BY send_at
        LIMIT $5 OFFSET $6`,
      projectId, opts.status ?? null, opts.channel ?? null, opts.from ?? null,
      opts.limit ?? 50, opts.offset ?? 0,
    );
  }

  async get(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM scheduled_messages WHERE id = $1 AND project_id = $2`, id, projectId,
    );
    if (!row) throw new NotFoundException('Scheduled message not found');
    return row;
  }

  @Audit('SCHEDULED_MESSAGE_CREATE', { resourceType: 'SCHEDULED_MESSAGE' })
  async schedule(projectId: string, tenantId: string, createdBy: string, input: {
    channel: string; toAddress: string; contactId?: string;
    templateId?: string; payloadJson?: Record<string, any>;
    sendAt: Date; timezone?: string; idempotencyKey?: string;
    recurrenceRule?: string; maxOccurrences?: number;
  }) {
    if (!VALID_CHANNELS.includes(input.channel as any)) {
      throw new BadRequestException(`Invalid channel: ${input.channel}`);
    }
    if (input.sendAt <= new Date()) {
      throw new BadRequestException('send_at must be in the future');
    }

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO scheduled_messages
         (project_id, tenant_id, channel, to_address, contact_id, template_id,
          payload_json, send_at, timezone, idempotency_key, recurrence_rule,
          max_occurrences, next_send_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::timestamptz,$9,$10,$11,$12,
               CASE WHEN $11 IS NOT NULL THEN $8::timestamptz ELSE NULL END, $13)
       ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO UPDATE SET updated_at = now()
       RETURNING *`,
      projectId, tenantId, input.channel, input.toAddress, input.contactId ?? null,
      input.templateId ?? null, JSON.stringify(input.payloadJson ?? {}),
      input.sendAt, input.timezone ?? 'UTC', input.idempotencyKey ?? null,
      input.recurrenceRule ?? null, input.maxOccurrences ?? null, createdBy,
    );
    return row;
  }

  @Audit('SCHEDULED_MESSAGE_CANCEL', { resourceType: 'SCHEDULED_MESSAGE' })
  async cancel(id: string, projectId: string, reason?: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE scheduled_messages
          SET status = 'CANCELLED', cancelled_at = now(),
              cancel_reason = $3, updated_at = now()
        WHERE id = $1 AND project_id = $2
          AND status IN ('SCHEDULED','PAUSED')
        RETURNING id, status`,
      id, projectId, reason ?? null,
    );
    if (!row) throw new NotFoundException('Scheduled message not found or not cancellable');
    return row;
  }

  async reschedule(id: string, projectId: string, sendAt: Date) {
    if (sendAt <= new Date()) throw new BadRequestException('New send_at must be in the future');
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE scheduled_messages
          SET send_at = $3, status = 'SCHEDULED', updated_at = now()
        WHERE id = $1 AND project_id = $2 AND status IN ('SCHEDULED','PAUSED')
        RETURNING id, send_at`,
      id, projectId, sendAt,
    );
    if (!row) throw new NotFoundException('Scheduled message not found or not reschedulable');
    return row;
  }

  // ── Dispatcher interface ───────────────────────────────────────────────────

  async claimDue(limit = 100): Promise<any[]> {
    return this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE scheduled_messages
          SET status = 'SENDING', updated_at = now()
        WHERE id IN (
          SELECT id FROM scheduled_messages
           WHERE status = 'SCHEDULED' AND send_at <= now()
           ORDER BY send_at
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING *`,
      limit,
    );
  }

  async getById(id: string): Promise<any | null> {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM scheduled_messages WHERE id = $1`, id,
    );
    return row ?? null;
  }

  async markSent(id: string, messageId: string) {
    const msg = await this.getById(id);
    if (!msg) return;
    const nextSendAt = this._nextOccurrence(msg);
    const exhausted = msg.max_occurrences && (msg.sent_count + 1) >= msg.max_occurrences;

    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_messages
          SET status = CASE
                WHEN recurrence_rule IS NOT NULL AND NOT $4::boolean THEN 'SCHEDULED'
                ELSE 'SENT'
              END,
              sent_count = sent_count + 1,
              message_id = COALESCE($3, message_id),
              next_send_at = CASE WHEN NOT $4::boolean THEN $5::timestamptz ELSE NULL END,
              send_at = CASE WHEN NOT $4::boolean AND $5::timestamptz IS NOT NULL THEN $5::timestamptz ELSE send_at END,
              updated_at = now()
        WHERE id = $1`,
      id, id, messageId, exhausted, nextSendAt ?? null,
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_message_runs
         (scheduled_id, occurrence_num, send_at, sent_at, message_id, status)
       VALUES ($1, (SELECT sent_count FROM scheduled_messages WHERE id = $1),
               now(), now(), $2, 'SENT')`,
      id, messageId,
    );
  }

  async markFailed(id: string, errorMsg: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_messages SET status = 'FAILED', updated_at = now() WHERE id = $1`, id,
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_message_runs
         (scheduled_id, occurrence_num, send_at, status, error_msg)
       VALUES ($1,
               (SELECT COALESCE(MAX(occurrence_num), 0) + 1 FROM scheduled_message_runs WHERE scheduled_id = $1),
               now(), 'FAILED', $2)`,
      id, errorMsg,
    );
  }

  private _nextOccurrence(msg: any): Date | null {
    // Stub: real impl parses iCal RRULE via rrule.js
    if (!msg.recurrence_rule) return null;
    const base = new Date(msg.send_at);
    base.setDate(base.getDate() + 7); // default weekly fallback
    return base;
  }

  async getRunHistory(scheduledId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM scheduled_message_runs WHERE scheduled_id = $1 ORDER BY occurrence_num`,
      scheduledId,
    );
  }
}
