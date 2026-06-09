// Audit log writer.
//
// Every mutation that touches tenant-owned data flows through `record()`.
// Rows are append-only and hash-chained: each row's row_hash is
// sha256(prevHash || canonicalJSON(this)) — a modified or deleted row
// breaks the chain and surfaces during integrity checks.
//
// We serialize hash-chain writes per-tenant via a Postgres advisory lock so
// two concurrent requests don't fork the chain. The lock is held only for
// the SELECT-prev → INSERT round-trip, which is sub-millisecond at our row
// counts; production swaps this for a per-tenant outbox-style worker once
// audit volume justifies it.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { CLS_REQUEST_CONTEXT, type RequestContext } from './context.js';
import { Prisma } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';

export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED';

export interface RecordAuditInput {
  tenantId: string;
  projectId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  outcome?: AuditOutcome;
  reason?: string | null;
  diff?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

interface AuditRow {
  id: string;
  tenant_id: string;
  project_id: string | null;
  actor_kind: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_ip: string | null;
  actor_ua: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  outcome: string;
  reason: string | null;
  request_id: string | null;
  diff_json: unknown;
  metadata_json: unknown;
  prev_hash: string | null;
  row_hash: string;
  occurred_at: Date;
}

@Injectable()
export class AuditService {
  private readonly log = new Logger(AuditService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CLS_REQUEST_CONTEXT) private readonly ctx: () => RequestContext | null,
  ) {}

  async record(input: RecordAuditInput): Promise<void> {
    const ctx = this.ctx();
    const requestId = ctx?.requestId ?? null;
    const actorKind = ctx?.actorKind ?? 'SYSTEM';
    const actorId = ctx?.actorId ?? null;
    const actorEmail = ctx?.actorEmail ?? null;
    const actorIp = ctx?.actorIp ?? null;
    const actorUa = ctx?.actorUa ?? null;

    const lockKey = lockKeyFromUuid(input.tenantId);

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKey})`;

        const [last] = await tx.$queryRaw<{ row_hash: string | null }[]>`
          SELECT row_hash FROM audit_events
          WHERE tenant_id = ${input.tenantId}::uuid
          ORDER BY occurred_at DESC
          LIMIT 1
        `;
        const prevHash = last?.row_hash ?? null;

        const occurredAt = new Date();
        const canonical = canonicalize({
          tenantId: input.tenantId,
          projectId: input.projectId ?? null,
          actorKind,
          actorId,
          actorEmail,
          actorIp,
          actorUa,
          action: input.action,
          resourceType: input.resourceType,
          resourceId: input.resourceId ?? null,
          outcome: input.outcome ?? 'SUCCESS',
          reason: input.reason ?? null,
          requestId,
          diff: input.diff ?? null,
          metadata: input.metadata ?? null,
          prevHash,
          occurredAt: occurredAt.toISOString(),
        });
        const rowHash = sha256Hex(`${prevHash ?? ''}|${canonical}`);

        await tx.$executeRaw`
          INSERT INTO audit_events
             (tenant_id, project_id, actor_kind, actor_id, actor_email, actor_ip,
              actor_ua, action, resource_type, resource_id, outcome, reason,
              request_id, diff_json, metadata_json, prev_hash, row_hash, occurred_at)
           VALUES (${input.tenantId}::uuid,
                   ${input.projectId ?? null}::uuid,
                   ${actorKind}::"AuditActorKind",
                   ${actorId}::uuid,
                   ${actorEmail},
                   ${actorIp}::inet,
                   ${actorUa},
                   ${input.action},
                   ${input.resourceType},
                   ${input.resourceId ?? null},
                   ${input.outcome ?? 'SUCCESS'},
                   ${input.reason ?? null},
                   ${requestId},
                   ${input.diff ? JSON.stringify(input.diff) : null}::jsonb,
                   ${input.metadata ? JSON.stringify(input.metadata) : null}::jsonb,
                   ${prevHash},
                   ${rowHash},
                   ${occurredAt})
        `;
      });
    } catch (e) {
      // Audit must never throw out of the request path — log + drop.
      this.log.warn(`audit record failed: ${(e as Error).message}`);
    }
  }

  async verifyChain(
    tenantId: string,
    since?: Date,
  ): Promise<{ ok: true } | { ok: false; brokenAt: string }> {
    const rows = await this.prisma.$queryRaw<AuditRow[]>`
      SELECT * FROM audit_events
      WHERE tenant_id = ${tenantId}::uuid
        ${since ? Prisma.sql`AND occurred_at >= ${since}` : Prisma.empty}
      ORDER BY occurred_at ASC
    `;
    let prev: string | null = null;
    for (const r of rows) {
      const canonical = canonicalize({
        tenantId: r.tenant_id,
        projectId: r.project_id,
        actorKind: r.actor_kind,
        actorId: r.actor_id,
        actorEmail: r.actor_email,
        actorIp: r.actor_ip,
        actorUa: r.actor_ua,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        outcome: r.outcome,
        reason: r.reason,
        requestId: r.request_id,
        diff: r.diff_json,
        metadata: r.metadata_json,
        prevHash: r.prev_hash,
        occurredAt: r.occurred_at.toISOString(),
      });
      const expected = sha256Hex(`${prev ?? ''}|${canonical}`);
      if (expected !== r.row_hash) return { ok: false, brokenAt: r.id };
      prev = r.row_hash;
    }
    return { ok: true };
  }
}

function canonicalize(obj: unknown): string {
  return JSON.stringify(sortKeys(obj));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      out[k] = sortKeys((v as Record<string, unknown>)[k]);
    }
    return out;
  }
  return v;
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function lockKeyFromUuid(uuid: string): bigint {
  const hex = uuid.replace(/-/g, '').slice(0, 16);
  const n = BigInt('0x' + hex);
  return n & 0x7fffffffffffffffn;
}
