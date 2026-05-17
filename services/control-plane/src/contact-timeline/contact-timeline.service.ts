import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type TimelineActorType = 'SYSTEM' | 'AGENT' | 'CONTACT' | 'AUTOMATION';

@Injectable()
export class ContactTimelineService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Append events ─────────────────────────────────────────────────────────

  async append(projectId: string, contactId: string, input: {
    eventType: string; channel?: string; messageId?: string;
    conversationId?: string; actorType?: TimelineActorType; actorId?: string;
    summary: string; metadataJson?: Record<string, any>; occurredAt?: Date;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO contact_timeline_events
         (project_id, contact_id, event_type, channel, message_id,
          conversation_id, actor_type, actor_id, summary, metadata_json, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
       RETURNING id, event_type, summary, occurred_at`,
      projectId, contactId, input.eventType, input.channel ?? null,
      input.messageId ?? null, input.conversationId ?? null,
      input.actorType ?? 'SYSTEM', input.actorId ?? null,
      input.summary, JSON.stringify(input.metadataJson ?? {}),
      input.occurredAt ?? new Date(),
    );
    return row;
  }

  async appendBatch(projectId: string, events: Array<{
    contactId: string; eventType: string; channel?: string; messageId?: string;
    conversationId?: string; actorType?: TimelineActorType; actorId?: string;
    summary: string; metadataJson?: Record<string, any>; occurredAt?: Date;
  }>) {
    if (!events.length) return { inserted: 0 };
    const values: any[] = [];
    const placeholders = events.map((e, i) => {
      const b = i * 11;
      values.push(
        projectId, e.contactId, e.eventType, e.channel ?? null,
        e.messageId ?? null, e.conversationId ?? null,
        e.actorType ?? 'SYSTEM', e.actorId ?? null,
        e.summary, JSON.stringify(e.metadataJson ?? {}),
        e.occurredAt ?? new Date(),
      );
      return `($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10}::jsonb,$${b+11})`;
    }).join(',');

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO contact_timeline_events
         (project_id, contact_id, event_type, channel, message_id, conversation_id,
          actor_type, actor_id, summary, metadata_json, occurred_at)
       VALUES ${placeholders}`,
      ...values,
    );
    return { inserted: events.length };
  }

  // ── Query ─────────────────────────────────────────────────────────────────

  async list(projectId: string, contactId: string, opts: {
    channel?: string; eventType?: string; actorType?: string;
    from?: Date; to?: Date; limit?: number; cursor?: Date;
  } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT e.id, e.event_type, e.channel, e.message_id, e.conversation_id,
              e.actor_type, e.actor_id, e.summary, e.metadata_json,
              e.occurred_at,
              p.note AS pin_note,
              p.pinned_by
         FROM contact_timeline_events e
    LEFT JOIN contact_timeline_pins p ON p.event_id = e.id
        WHERE e.project_id = $1
          AND e.contact_id = $2
          AND ($3::text IS NULL OR e.channel = $3)
          AND ($4::text IS NULL OR e.event_type = $4)
          AND ($5::text IS NULL OR e.actor_type = $5)
          AND ($6::timestamptz IS NULL OR e.occurred_at >= $6)
          AND ($7::timestamptz IS NULL OR e.occurred_at <= $7)
          AND ($8::timestamptz IS NULL OR e.occurred_at < $8)
        ORDER BY e.occurred_at DESC
        LIMIT $9`,
      projectId, contactId,
      opts.channel ?? null, opts.eventType ?? null, opts.actorType ?? null,
      opts.from ?? null, opts.to ?? null, opts.cursor ?? null,
      opts.limit ?? 50,
    );
  }

  async getEventTypes(projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT DISTINCT event_type, COUNT(*)::int AS count
         FROM contact_timeline_events
        WHERE project_id = $1 AND contact_id = $2
        GROUP BY event_type ORDER BY count DESC`,
      projectId, contactId,
    );
  }

  async recentActivity(projectId: string, opts: {
    limit?: number; channel?: string;
  } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT e.id, e.contact_id, e.event_type, e.channel,
              e.summary, e.actor_type, e.occurred_at
         FROM contact_timeline_events e
        WHERE e.project_id = $1
          AND ($2::text IS NULL OR e.channel = $2)
        ORDER BY e.occurred_at DESC
        LIMIT $3`,
      projectId, opts.channel ?? null, opts.limit ?? 20,
    );
  }

  // ── Pins ──────────────────────────────────────────────────────────────────

  async pinEvent(eventId: string, pinnedBy: string, note?: string) {
    const [event] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM contact_timeline_events WHERE id = $1`, eventId,
    );
    if (!event) throw new NotFoundException('Timeline event not found');

    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO contact_timeline_pins (event_id, pinned_by, note)
       VALUES ($1,$2,$3)
       ON CONFLICT (event_id, pinned_by) DO UPDATE SET note = EXCLUDED.note
       RETURNING *`,
      eventId, pinnedBy, note ?? null,
    );
    return row;
  }

  async unpinEvent(eventId: string, pinnedBy: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM contact_timeline_pins WHERE event_id = $1 AND pinned_by = $2`,
      eventId, pinnedBy,
    );
  }

  async listPinnedEvents(projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT e.id, e.event_type, e.channel, e.summary, e.occurred_at,
              p.note, p.pinned_by, p.pinned_at
         FROM contact_timeline_pins p
         JOIN contact_timeline_events e ON e.id = p.event_id
        WHERE e.project_id = $1 AND e.contact_id = $2
        ORDER BY e.occurred_at DESC`,
      projectId, contactId,
    );
  }
}
