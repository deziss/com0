// Tenant clone — production → staging with deterministic PII redaction.
//
// The control-plane row is the order; the actual copy runs on a
// separate worker that has IAM grants to both source + destination
// schemas. This service is the orchestration + redaction-helper
// layer:
//
//   • enqueue() creates the row
//   • redactRow() is the deterministic transformer the worker calls
//     on every record before it lands in the destination
//   • markCompleted / markFailed close the loop
//
// The redaction is deterministic per (source_tenant, real_value) so
// the same fake email shows up on the same fake contact across
// re-clones. That keeps integration tests stable: a test that asserts
// "the second contact has email user-aB12@example.test" doesn't break
// when staging is re-cloned.

import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type CloneScope = 'FULL' | 'MESSAGES_ONLY' | 'CONFIG_ONLY';
export type CloneRedaction = 'STRICT' | 'LIGHT';

export interface TenantClone {
  id: string;
  sourceTenantId: string;
  destinationTenantId: string;
  scope: CloneScope;
  redaction: CloneRedaction;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  summary: Record<string, number> | null;
  errorMessage: string | null;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  revokedAt: string | null;
}

@Injectable()
export class TenantCloneService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle --------------------------------------------------

  async enqueue(input: {
    sourceTenantId: string;
    destinationTenantId: string;
    requestedBy: string;
    scope?: CloneScope;
    redaction?: CloneRedaction;
  }): Promise<TenantClone> {
    if (input.sourceTenantId === input.destinationTenantId) {
      throw new BadRequestException('source and destination tenants must differ');
    }
    // Refuse to clone *into* a non-empty tenant — staging clones should
    // hit a freshly-created destination so we don't merge two
    // customer datasets.
    const destRows = await this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT COUNT(*)::bigint AS n FROM messages WHERE tenant_id = $1::uuid`,
      input.destinationTenantId,
    );
    const dest = Number(destRows[0]?.n ?? 0);
    if (dest > 0) {
      throw new BadRequestException(
        'destination tenant already has data; clones must target a fresh tenant',
      );
    }
    // Prevent multiple concurrent clones into the same destination.
    type Row = { count: bigint };
    const inflight = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count FROM tenant_clones
       WHERE destination_tenant_id = $1::uuid AND status IN ('QUEUED','RUNNING')`,
      input.destinationTenantId,
    );
    if (Number(inflight[0]?.count ?? 0) > 0) {
      throw new BadRequestException('a clone is already in flight for this destination');
    }

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_clones
        (id, source_tenant_id, destination_tenant_id, requested_by, scope, redaction)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6)`,
      id,
      input.sourceTenantId,
      input.destinationTenantId,
      input.requestedBy,
      input.scope ?? 'FULL',
      input.redaction ?? 'STRICT',
    );
    return this.get(id);
  }

  async markCompleted(id: string, summary: Record<string, number>): Promise<TenantClone> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_clones SET status = 'COMPLETED', completed_at = now(),
              summary_json = $1::jsonb
       WHERE id = $2::uuid AND status = 'RUNNING'`,
      JSON.stringify(summary),
      id,
    );
    return this.get(id);
  }

  async markFailed(id: string, message: string): Promise<TenantClone> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_clones SET status = 'FAILED', completed_at = now(),
              error_message = $1
       WHERE id = $2::uuid AND status IN ('QUEUED','RUNNING')`,
      message.slice(0, 500),
      id,
    );
    return this.get(id);
  }

  async claimNext(): Promise<TenantClone | null> {
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH due AS (
         SELECT id FROM tenant_clones
         WHERE status = 'QUEUED'
         ORDER BY queued_at ASC
         FOR UPDATE SKIP LOCKED LIMIT 1
       )
       UPDATE tenant_clones SET status = 'RUNNING', started_at = now()
       FROM due WHERE tenant_clones.id = due.id
       RETURNING tenant_clones.id`,
    );
    if (!rows[0]) return null;
    return this.get(rows[0].id);
  }

  // The source tenant's superadmin can revoke a clone they
  // authorised — useful if the staging environment turns out to be
  // less secure than expected. The worker exits at its next
  // checkpoint when it sees `revoked_at`.
  async revoke(input: { id: string; sourceTenantId: string; revokedBy: string }): Promise<TenantClone> {
    const clone = await this.get(input.id);
    if (clone.sourceTenantId !== input.sourceTenantId) {
      throw new ForbiddenException('only the source tenant may revoke');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_clones SET revoked_at = now(), revoked_by = $1::uuid,
              status = CASE WHEN status IN ('QUEUED','RUNNING') THEN 'CANCELLED' ELSE status END
       WHERE id = $2::uuid`,
      input.revokedBy,
      input.id,
    );
    return this.get(input.id);
  }

  // ---------- Reads -----------------------------------------------------

  async list(sourceTenantId: string, limit = 50): Promise<TenantClone[]> {
    type Row = RawClone;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM tenant_clones
       WHERE source_tenant_id = $1::uuid
       ORDER BY queued_at DESC LIMIT $2`,
      sourceTenantId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map(toClone);
  }

  async get(id: string): Promise<TenantClone> {
    const rows = await this.prisma.$queryRawUnsafe<RawClone[]>(
      `SELECT * FROM tenant_clones WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    if (!rows[0]) throw new NotFoundException('clone not found');
    return toClone(rows[0]);
  }

  // ---------- Redaction helpers -----------------------------------------
  //
  // The worker calls these per-row. They're pure + deterministic so the
  // worker stays simple.

  redactEmail(sourceTenantId: string, email: string | null, profile: CloneRedaction): string | null {
    if (!email) return email;
    if (profile === 'LIGHT') return email;
    const seed = hmac(sourceTenantId, email).slice(0, 8);
    return `user-${seed}@example.test`;
  }

  redactPhone(sourceTenantId: string, phone: string | null, profile: CloneRedaction): string | null {
    if (!phone) return phone;
    if (profile === 'LIGHT') return phone;
    const seed = hmac(sourceTenantId, phone).slice(0, 7);
    return '+1555' + seed.replace(/[^0-9]/g, '0').padEnd(7, '0').slice(0, 7);
  }

  redactName(sourceTenantId: string, value: string | null, profile: CloneRedaction): string | null {
    if (!value) return value;
    if (profile === 'LIGHT') return value;
    return `Sample ${hmac(sourceTenantId, value).slice(0, 6)}`;
  }

  // For the deep `payloadJson` blobs on Message — replace anything that
  // looks like an email or phone, leave structure intact. Worker uses
  // this on every Message it copies.
  redactPayload(sourceTenantId: string, payload: unknown, profile: CloneRedaction): unknown {
    if (profile === 'LIGHT') return payload;
    if (payload === null || payload === undefined) return payload;
    if (typeof payload === 'string') {
      return payload
        .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, (match) =>
          this.redactEmail(sourceTenantId, match, profile)!,
        )
        .replace(/\+\d{8,15}/g, (match) => this.redactPhone(sourceTenantId, match, profile)!);
    }
    if (Array.isArray(payload)) {
      return payload.map((p) => this.redactPayload(sourceTenantId, p, profile));
    }
    if (typeof payload === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
        out[k] = this.redactPayload(sourceTenantId, v, profile);
      }
      return out;
    }
    return payload;
  }
}

// ---------- Helpers --------------------------------------------------------

function hmac(seed: string, value: string): string {
  return crypto.createHmac('sha256', seed).update(value).digest('hex');
}

interface RawClone {
  id: string;
  source_tenant_id: string;
  destination_tenant_id: string;
  scope: CloneScope;
  redaction: CloneRedaction;
  status: TenantClone['status'];
  summary_json: Record<string, number> | null;
  error_message: string | null;
  queued_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  revoked_at: Date | null;
}

function toClone(r: RawClone): TenantClone {
  return {
    id: r.id,
    sourceTenantId: r.source_tenant_id,
    destinationTenantId: r.destination_tenant_id,
    scope: r.scope,
    redaction: r.redaction,
    status: r.status,
    summary: r.summary_json,
    errorMessage: r.error_message,
    queuedAt: r.queued_at.toISOString(),
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    revokedAt: r.revoked_at?.toISOString() ?? null,
  };
}
