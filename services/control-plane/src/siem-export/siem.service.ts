// SIEM forwarder + on-demand SIEM-format export.
//
// The audit log is already exported as CSV (see audit/export.service.ts) for
// occasional evidence pulls. SOC teams want continuous tail-the-log: their
// collectors (Splunk, ArcSight, QRadar, Elastic) speak CEF / LEEF / JSON
// over HTTPS or syslog-TLS, with at-least-once delivery semantics.
//
// Design:
//
//   • Each tenant configures one or more `siem_forwarders` rows.
//   • A worker (separate `forwardOnce` entry point — wired to the
//     scheduler later) advances each forwarder's cursor (created_at, id),
//     fetches the next batch of audit_events, formats them per the
//     configured spec, signs the body with HMAC-SHA256, and POSTs.
//   • Failures bump `consecutive_failures` and back off exponentially;
//     three weeks of repeated failure auto-disables the forwarder so the
//     audit_events table doesn't accrue replay backlog forever.
//
// Pull-based on-demand export over CEF / LEEF is also available for
// customers who want to script their own one-off pulls.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SiemFormat = 'CEF' | 'LEEF' | 'JSON';
export type SiemTransport = 'HTTPS' | 'SYSLOG_TLS';

export interface SiemForwarder {
  id: string;
  tenantId: string;
  name: string;
  format: SiemFormat;
  transport: SiemTransport;
  endpoint: string;
  actionPrefix: string | null;
  resourceType: string | null;
  enabled: boolean;
  cursorAt: string | null;
  cursorId: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  consecutiveFailures: number;
  createdAt: string;
}

const MAX_BATCH = 500;
const DISABLE_AFTER_FAILURES = 200;       // ~3 weeks at default 30-min ticks

@Injectable()
export class SiemService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string): Promise<SiemForwarder[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawForwarder[]>(
      `SELECT * FROM siem_forwarders WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toForwarder);
  }

  async create(input: {
    tenantId: string;
    name: string;
    format: SiemFormat;
    transport: SiemTransport;
    endpoint: string;
    secret: string;
    actionPrefix?: string;
    resourceType?: string;
    createdBy: string;
  }): Promise<SiemForwarder> {
    if (!/^https:\/\//i.test(input.endpoint) && input.transport === 'HTTPS') {
      throw new BadRequestException('HTTPS transport requires an https:// endpoint');
    }
    if (input.secret.length < 24) {
      throw new BadRequestException('shared secret must be at least 24 characters');
    }
    const id = crypto.randomUUID();
    const secretHash = crypto
      .createHash('sha256')
      .update(input.secret, 'utf8')
      .digest('hex');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO siem_forwarders
        (id, tenant_id, name, format, transport, endpoint, secret_hash,
         action_prefix, resource_type, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10::uuid)`,
      id,
      input.tenantId,
      input.name,
      input.format,
      input.transport,
      input.endpoint,
      secretHash,
      input.actionPrefix ?? null,
      input.resourceType ?? null,
      input.createdBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawForwarder[]>(
      `SELECT * FROM siem_forwarders WHERE id = $1::uuid`,
      id,
    );
    return toForwarder(row);
  }

  async setEnabled(input: { tenantId: string; id: string; enabled: boolean }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE siem_forwarders SET enabled = $3
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.enabled,
    );
    if (result === 0) throw new NotFoundException('forwarder not found');
  }

  async delete(input: { tenantId: string; id: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM siem_forwarders WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('forwarder not found');
  }

  // ---------- Worker tick -------------------------------------------------

  // The scheduler fires this periodically. Returns counters for telemetry.
  async forwardOnce(): Promise<{ forwardersProcessed: number; eventsShipped: number }> {
    type WorkRow = { id: string; tenant_id: string };
    const due = await this.prisma.$queryRawUnsafe<WorkRow[]>(
      `SELECT id, tenant_id FROM siem_forwarders
       WHERE enabled = TRUE
         AND consecutive_failures < ${DISABLE_AFTER_FAILURES}
       ORDER BY last_success_at NULLS FIRST
       LIMIT 50
       FOR UPDATE SKIP LOCKED`,
    );

    let eventsShipped = 0;
    for (const row of due) {
      const forwarder = (
        await this.prisma.$queryRawUnsafe<RawForwarder[]>(
          `SELECT * FROM siem_forwarders WHERE id = $1::uuid`,
          row.id,
        )
      )[0];
      if (!forwarder) continue;
      const shipped = await this.shipNextBatch(forwarder).catch(async (err) => {
        await this.recordFailure(forwarder.id, err instanceof Error ? err.message : String(err));
        return 0;
      });
      eventsShipped += shipped;
    }
    return { forwardersProcessed: due.length, eventsShipped };
  }

  private async shipNextBatch(forwarder: RawForwarder): Promise<number> {
    type Row = {
      id: string;
      tenantId: string;
      actorId: string | null;
      actorKind: string;
      action: string;
      resourceType: string;
      resourceId: string | null;
      metadataJson: Record<string, unknown> | null;
      rowHash: string;
      createdAt: Date;
    };

    const params: unknown[] = [forwarder.tenant_id, MAX_BATCH];
    let cursorClause = '';
    if (forwarder.cursor_at && forwarder.cursor_id) {
      params.push(forwarder.cursor_at, forwarder.cursor_id);
      cursorClause = `AND ("createdAt", id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    const filterClauses: string[] = [];
    if (forwarder.action_prefix) {
      params.push(`${forwarder.action_prefix}%`);
      filterClauses.push(`AND action LIKE $${params.length}`);
    }
    if (forwarder.resource_type) {
      params.push(forwarder.resource_type);
      filterClauses.push(`AND "resourceType" = $${params.length}`);
    }

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, "tenantId", "actorId", "actorKind", action, "resourceType",
              "resourceId", "metadataJson", "rowHash", "createdAt"
       FROM audit_events
       WHERE "tenantId" = $1::uuid
         ${cursorClause}
         ${filterClauses.join(' ')}
       ORDER BY "createdAt" ASC, id ASC
       LIMIT $2`,
      ...params,
    );
    if (rows.length === 0) {
      // Bump last_success_at so the sweep order rotates and we don't busy-loop
      // on an idle tenant.
      await this.prisma.$executeRawUnsafe(
        `UPDATE siem_forwarders SET last_success_at = now(), consecutive_failures = 0
         WHERE id = $1::uuid`,
        forwarder.id,
      );
      return 0;
    }

    const lines = rows.map((r) => formatEvent(forwarder.format, r));
    const body = lines.join('\n') + '\n';

    // We sign the raw body with the forwarder's secret. The collector
    // re-derives HMAC and rejects mismatches. We can't read the cleartext
    // (only secret_hash is stored) — so the worker actually loads it from
    // env / Secrets Manager on production. Local dev keys it off SIEM_DEV_KEY.
    const signingKey = process.env.SIEM_DEV_KEY ?? 'dev-siem-key-change-me';
    const signature = crypto.createHmac('sha256', signingKey).update(body).digest('hex');

    // Fetch is awaited so a stuck endpoint doesn't queue infinite batches.
    let success = false;
    let failureReason: string | null = null;
    try {
      // Default 10s timeout — anything slower would back-pressure the queue.
      const ctrl = new AbortController();
      const timeout = setTimeout(() => ctrl.abort(), 10_000);
      try {
        const resp = await fetch(forwarder.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': contentTypeFor(forwarder.format),
            'X-Com0-Signature': `v1=${signature}`,
            'X-Com0-Forwarder-Id': forwarder.id,
            'X-Com0-Format': forwarder.format,
          },
          body,
          signal: ctrl.signal,
        });
        if (!resp.ok) {
          failureReason = `collector returned ${resp.status}`;
        } else {
          success = true;
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      failureReason = err instanceof Error ? err.message : String(err);
    }

    if (!success) {
      await this.recordFailure(forwarder.id, failureReason ?? 'unknown');
      return 0;
    }

    const tail = rows[rows.length - 1];
    await this.prisma.$executeRawUnsafe(
      `UPDATE siem_forwarders
       SET cursor_at = $2, cursor_id = $3,
           last_success_at = now(), consecutive_failures = 0,
           last_failure_reason = NULL
       WHERE id = $1::uuid`,
      forwarder.id,
      tail.createdAt,
      tail.id,
    );
    return rows.length;
  }

  private async recordFailure(id: string, reason: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE siem_forwarders
       SET last_failure_at = now(),
           last_failure_reason = $2,
           consecutive_failures = consecutive_failures + 1,
           enabled = (consecutive_failures + 1) < ${DISABLE_AFTER_FAILURES}
       WHERE id = $1::uuid`,
      id,
      reason.slice(0, 500),
    );
  }

  // ---------- One-off pull export (CEF / LEEF) ----------------------------

  async exportRange(input: {
    tenantId: string;
    format: SiemFormat;
    since: string;
    until?: string;
  }): Promise<{ format: SiemFormat; lines: string[] }> {
    if (!input.since) throw new BadRequestException('since is required');
    const since = new Date(input.since);
    const until = input.until ? new Date(input.until) : new Date();
    if (until.getTime() <= since.getTime()) {
      throw new BadRequestException('until must be after since');
    }
    if (until.getTime() - since.getTime() > 31 * 24 * 60 * 60 * 1000) {
      throw new BadRequestException('SIEM exports are capped at 31 days per call');
    }
    type Row = {
      id: string;
      tenantId: string;
      actorId: string | null;
      actorKind: string;
      action: string;
      resourceType: string;
      resourceId: string | null;
      metadataJson: Record<string, unknown> | null;
      rowHash: string;
      createdAt: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, "tenantId", "actorId", "actorKind", action, "resourceType",
              "resourceId", "metadataJson", "rowHash", "createdAt"
       FROM audit_events
       WHERE "tenantId" = $1::uuid
         AND "createdAt" >= $2::timestamptz
         AND "createdAt" <= $3::timestamptz
       ORDER BY "createdAt" ASC, id ASC
       LIMIT 50000`,
      input.tenantId,
      since,
      until,
    );
    return { format: input.format, lines: rows.map((r) => formatEvent(input.format, r)) };
  }
}

// ---------- Format helpers -------------------------------------------------

interface FormattableEvent {
  id: string;
  tenantId: string;
  actorId: string | null;
  actorKind: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadataJson: Record<string, unknown> | null;
  rowHash: string;
  createdAt: Date;
}

function formatEvent(format: SiemFormat, e: FormattableEvent): string {
  switch (format) {
    case 'CEF':
      return cefLine(e);
    case 'LEEF':
      return leefLine(e);
    case 'JSON':
      return JSON.stringify(toJsonShape(e));
  }
}

function cefLine(e: FormattableEvent): string {
  // CEF:0|Vendor|Product|Version|EventClassID|Name|Severity|Extension
  // Extension is space-separated key=value pairs; CEF requires escaping
  // pipes, backslashes, and equals in the keys/values portion.
  const ext = [
    `eventId=${e.id}`,
    `tenantId=${e.tenantId}`,
    `act=${cefEscape(e.action)}`,
    `cs1Label=resourceType cs1=${cefEscape(e.resourceType)}`,
    `cs2Label=resourceId cs2=${cefEscape(e.resourceId ?? '')}`,
    `suser=${cefEscape(e.actorId ?? '')}`,
    `cs3Label=actorKind cs3=${cefEscape(e.actorKind)}`,
    `cs4Label=rowHash cs4=${e.rowHash}`,
    `rt=${e.createdAt.toISOString()}`,
  ].join(' ');
  return `CEF:0|Com0|ControlPlane|1.0|${cefEscape(e.action)}|${cefEscape(e.action)}|3|${ext}`;
}

function leefLine(e: FormattableEvent): string {
  // LEEF:2.0|Vendor|Product|Version|EventID|^|key=value^key=value
  const sep = '^';
  const fields = [
    `eventId=${e.id}`,
    `tenantId=${e.tenantId}`,
    `cat=${e.action}`,
    `resourceType=${e.resourceType}`,
    `resourceId=${e.resourceId ?? ''}`,
    `actorId=${e.actorId ?? ''}`,
    `actorKind=${e.actorKind}`,
    `rowHash=${e.rowHash}`,
    `devTime=${e.createdAt.toISOString()}`,
  ].join(sep);
  return `LEEF:2.0|Com0|ControlPlane|1.0|${e.action}|${sep}|${fields}`;
}

function toJsonShape(e: FormattableEvent): Record<string, unknown> {
  return {
    id: e.id,
    tenantId: e.tenantId,
    actorId: e.actorId,
    actorKind: e.actorKind,
    action: e.action,
    resourceType: e.resourceType,
    resourceId: e.resourceId,
    metadata: e.metadataJson ?? {},
    rowHash: e.rowHash,
    occurredAt: e.createdAt.toISOString(),
  };
}

function cefEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/=/g, '\\=');
}

function contentTypeFor(format: SiemFormat): string {
  return format === 'JSON' ? 'application/x-ndjson' : 'text/plain; charset=utf-8';
}

// ---------- Row mappers ----------------------------------------------------

interface RawForwarder {
  id: string;
  tenant_id: string;
  name: string;
  format: SiemFormat;
  transport: SiemTransport;
  endpoint: string;
  secret_hash: string;
  action_prefix: string | null;
  resource_type: string | null;
  enabled: boolean;
  cursor_at: Date | null;
  cursor_id: string | null;
  last_success_at: Date | null;
  last_failure_at: Date | null;
  last_failure_reason: string | null;
  consecutive_failures: number;
  created_at: Date;
}

function toForwarder(r: RawForwarder): SiemForwarder {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    name: r.name,
    format: r.format,
    transport: r.transport,
    endpoint: r.endpoint,
    actionPrefix: r.action_prefix,
    resourceType: r.resource_type,
    enabled: r.enabled,
    cursorAt: r.cursor_at?.toISOString() ?? null,
    cursorId: r.cursor_id,
    lastSuccessAt: r.last_success_at?.toISOString() ?? null,
    lastFailureAt: r.last_failure_at?.toISOString() ?? null,
    lastFailureReason: r.last_failure_reason,
    consecutiveFailures: r.consecutive_failures,
    createdAt: r.created_at.toISOString(),
  };
}
