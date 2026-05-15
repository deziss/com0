// Audit log writer.
//
// Every mutation that touches tenant-owned data flows through `record()`.
// Rows are append-only and hash-chained: each row's `rowHash` is
// sha256(prevHash || canonicalJSON(this)) — so a modified or deleted row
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
import { PrismaService } from '../common/prisma.service.js';

export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED';

export interface RecordAuditInput {
  tenantId: string;
  projectId?: string | null;
  action: string;            // e.g. "project.create", "api_key.revoke"
  resourceType: string;      // e.g. "Project", "ApiKey"
  resourceId?: string | null;
  outcome?: AuditOutcome;
  reason?: string | null;
  diff?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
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

    // Lock per-tenant. The lock key is a 64-bit number derived from the
    // tenant uuid; collisions across tenants are extremely unlikely and
    // would just briefly serialise unrelated audit writes.
    const lockKey = lockKeyFromUuid(input.tenantId);

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock($1)`, lockKey);

        const last = await tx.auditEvent.findFirst({
          where: { tenantId: input.tenantId },
          orderBy: { occurredAt: 'desc' },
          select: { rowHash: true },
        });
        const prevHash = last?.rowHash ?? null;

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

        await tx.auditEvent.create({
          data: {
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
            diffJson: (input.diff ?? undefined) as any,
            metadataJson: (input.metadata ?? undefined) as any,
            prevHash,
            rowHash,
            occurredAt,
          },
        });
      });
    } catch (e) {
      // Audit must never throw out of the request path — log + drop.
      this.log.warn(`audit record failed: ${(e as Error).message}`);
    }
  }

  /**
   * Walk the chain for a tenant and verify every row's rowHash matches
   * sha256(prevHash || canonicalJSON(row)). Returns the first mismatch.
   * Used by SOC 2 attestation tooling and by ad-hoc support investigations.
   */
  async verifyChain(tenantId: string, since?: Date): Promise<{ ok: true } | { ok: false; brokenAt: string }> {
    const rows = await this.prisma.auditEvent.findMany({
      where: { tenantId, ...(since ? { occurredAt: { gte: since } } : {}) },
      orderBy: { occurredAt: 'asc' },
    });
    let prev: string | null = null;
    for (const r of rows) {
      const canonical = canonicalize({
        tenantId: r.tenantId,
        projectId: r.projectId,
        actorKind: r.actorKind,
        actorId: r.actorId,
        actorEmail: r.actorEmail,
        actorIp: r.actorIp,
        actorUa: r.actorUa,
        action: r.action,
        resourceType: r.resourceType,
        resourceId: r.resourceId,
        outcome: r.outcome,
        reason: r.reason,
        requestId: r.requestId,
        diff: r.diffJson,
        metadata: r.metadataJson,
        prevHash: r.prevHash,
        occurredAt: r.occurredAt.toISOString(),
      });
      const expected = sha256Hex(`${prev ?? ''}|${canonical}`);
      if (expected !== r.rowHash) return { ok: false, brokenAt: r.id };
      prev = r.rowHash;
    }
    return { ok: true };
  }
}

function canonicalize(obj: unknown): string {
  // Stable JSON: sort keys at every level.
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

/** Convert a uuid to a stable bigint suitable for pg_advisory_xact_lock. */
function lockKeyFromUuid(uuid: string): bigint {
  const hex = uuid.replace(/-/g, '').slice(0, 16);
  // Postgres advisory lock keys are signed 64-bit; mask the high bit off.
  const n = BigInt('0x' + hex);
  return n & 0x7fffffffffffffffn;
}
