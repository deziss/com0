// Customer journey timeline replay.
//
// Unified chronological view of everything a contact has done with the
// tenant — messages, conversations, surveys, billing, logins, etc.
// Every relevant module emits journey_event rows via `record()`; the
// dashboard reads them with `timelineForContact()`.
//
// We cap payload size at 4KB at write time so a malicious producer
// can't blow up the timeline. The dashboard renders the JSONB inline
// (it's small) — deep dives use source_type + source_id to navigate to
// the origin resource.
//
// Retention is per-tenant: we don't drop on a fixed schedule here, the
// data-exports module handles purge under the tenant's configured TTL.

import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type Severity = 'INFO' | 'SUCCESS' | 'WARNING' | 'ERROR';

export interface JourneyEvent {
  id: string;
  tenantId: string;
  projectId: string;
  contactId: string;
  kind: string;
  sourceType: string | null;
  sourceId: string | null;
  channel: string | null;
  payload: Record<string, unknown>;
  severity: Severity;
  occurredAt: string;
}

export interface JourneyPage {
  events: JourneyEvent[];
  nextCursor: string | null;       // base64 (occurred_at|id) pair
}

const MAX_PAYLOAD_BYTES = 4 * 1024;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

@Injectable()
export class JourneyTimelineService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Emit --------------------------------------------------------

  async record(input: {
    tenantId: string;
    projectId: string;
    contactId: string;
    kind: string;
    sourceType?: string;
    sourceId?: string;
    channel?: string;
    payload?: Record<string, unknown>;
    severity?: Severity;
    occurredAt?: string;
  }): Promise<void> {
    const payloadJson = JSON.stringify(input.payload ?? {});
    if (Buffer.byteLength(payloadJson, 'utf8') > MAX_PAYLOAD_BYTES) {
      throw new BadRequestException(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
    }
    const occurredAt = input.occurredAt ? new Date(input.occurredAt) : new Date();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO journey_events
         (tenant_id, project_id, contact_id, kind, source_type, source_id,
          channel, payload, severity, occurred_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid,
               $7, $8::jsonb, COALESCE($9, 'INFO'), $10)`,
      input.tenantId,
      input.projectId,
      input.contactId,
      input.kind,
      input.sourceType ?? null,
      input.sourceId ?? null,
      input.channel ?? null,
      payloadJson,
      input.severity,
      occurredAt,
    );
  }

  // Bulk emit. Producers that have a stream of events (e.g. a workflow
  // that fires many steps in one transaction) should batch through here.
  async recordBulk(events: Parameters<JourneyTimelineService['record']>[0][]): Promise<{ recorded: number }> {
    let recorded = 0;
    for (const ev of events) {
      await this.record(ev);
      recorded++;
    }
    return { recorded };
  }

  // ---------- Read --------------------------------------------------------

  async timelineForContact(input: {
    tenantId: string;
    contactId: string;
    cursor?: string;
    limit?: number;
    kindPrefix?: string;
    since?: string;
    until?: string;
  }): Promise<JourneyPage> {
    const limit = Math.min(input.limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const params: unknown[] = [input.tenantId, input.contactId, limit];
    const clauses: string[] = [];
    if (input.cursor) {
      const decoded = decodeCursor(input.cursor);
      if (!decoded) throw new BadRequestException('invalid cursor');
      params.push(decoded.occurredAt, decoded.id);
      clauses.push(
        `AND (occurred_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
      );
    }
    if (input.kindPrefix) {
      params.push(`${input.kindPrefix}%`);
      clauses.push(`AND kind LIKE $${params.length}`);
    }
    if (input.since) {
      params.push(new Date(input.since));
      clauses.push(`AND occurred_at >= $${params.length}::timestamptz`);
    }
    if (input.until) {
      params.push(new Date(input.until));
      clauses.push(`AND occurred_at <= $${params.length}::timestamptz`);
    }
    type Row = {
      id: string;
      tenant_id: string;
      project_id: string;
      contact_id: string;
      kind: string;
      source_type: string | null;
      source_id: string | null;
      channel: string | null;
      payload: Record<string, unknown>;
      severity: Severity;
      occurred_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, contact_id, kind, source_type,
              source_id, channel, payload, severity, occurred_at
       FROM journey_events
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
         ${clauses.join(' ')}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $3`,
      ...params,
    );
    const events = rows.map(toEvent);
    const nextCursor =
      rows.length === limit
        ? encodeCursor(rows[rows.length - 1].occurred_at, rows[rows.length - 1].id)
        : null;
    return { events, nextCursor };
  }

  async kindBreakdown(input: {
    tenantId: string;
    contactId: string;
    days?: number;
  }): Promise<{ kind: string; count: number }[]> {
    const days = input.days ?? 90;
    type Row = { kind: string; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT kind, COUNT(*)::bigint AS count
       FROM journey_events
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid
         AND occurred_at >= now() - ($3 || ' days')::interval
       GROUP BY kind
       ORDER BY COUNT(*) DESC`,
      input.tenantId,
      input.contactId,
      String(days),
    );
    return rows.map((r) => ({ kind: r.kind, count: Number(r.count) }));
  }

  async eventsBySource(input: {
    tenantId: string;
    sourceType: string;
    sourceId: string;
  }): Promise<JourneyEvent[]> {
    type Row = {
      id: string;
      tenant_id: string;
      project_id: string;
      contact_id: string;
      kind: string;
      source_type: string | null;
      source_id: string | null;
      channel: string | null;
      payload: Record<string, unknown>;
      severity: Severity;
      occurred_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, project_id, contact_id, kind, source_type,
              source_id, channel, payload, severity, occurred_at
       FROM journey_events
       WHERE tenant_id = $1::uuid AND source_type = $2 AND source_id = $3::uuid
       ORDER BY occurred_at DESC
       LIMIT 200`,
      input.tenantId,
      input.sourceType,
      input.sourceId,
    );
    return rows.map(toEvent);
  }
}

// ---------- Helpers --------------------------------------------------------

function toEvent(r: {
  id: string;
  tenant_id: string;
  project_id: string;
  contact_id: string;
  kind: string;
  source_type: string | null;
  source_id: string | null;
  channel: string | null;
  payload: Record<string, unknown>;
  severity: Severity;
  occurred_at: Date;
}): JourneyEvent {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    contactId: r.contact_id,
    kind: r.kind,
    sourceType: r.source_type,
    sourceId: r.source_id,
    channel: r.channel,
    payload: r.payload,
    severity: r.severity,
    occurredAt: r.occurred_at.toISOString(),
  };
}

function encodeCursor(occurredAt: Date, id: string): string {
  return Buffer.from(`${occurredAt.toISOString()}|${id}`).toString('base64url');
}

function decodeCursor(cursor: string): { occurredAt: Date; id: string } | null {
  try {
    const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    if (!iso || !id) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return { occurredAt: d, id };
  } catch {
    return null;
  }
}
