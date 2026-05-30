// Per-channel quota allocator.
//
// `limits` enforces plan-level monthly caps; this service is the next
// layer down — divides the tenant's monthly capacity across projects
// and channels so the transactional project doesn't get starved by the
// marketing project's blast.
//
// Resolution order at `reserve()`:
//   1. Look for a (tenant, project, channel) row → use it.
//   2. Fall back to a tenant-wide (tenant, NULL, channel) row → use it.
//   3. No row at all → allow (no quota configured = no limit).
//
// Concurrency: reservations use a CTE with `RETURNING` so the conditional
// increment and the "did we have headroom?" check are atomic — no
// fetch-then-update race that could overshoot.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PeriodKind = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ROLLING_30D';
export type OveragePolicy = 'HARD_BLOCK' | 'SOFT_ALERT' | 'BURST_10' | 'BURST_25' | 'BURST_50';
export type Channel = 'SMS' | 'EMAIL' | 'WHATSAPP' | 'RCS' | 'VOICE' | 'PUSH' | 'SOCIAL_DM';

export interface QuotaAllocation {
  id: string;
  tenantId: string;
  projectId: string | null;
  channel: Channel;
  periodCapacity: number;
  consumed: number;
  periodKind: PeriodKind;
  periodStart: string;
  periodEnd: string;
  overagePolicy: OveragePolicy;
  exhaustedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReservationResult {
  ok: boolean;
  allocationId: string | null;
  consumed: number;
  remaining: number;
  capacity: number;
  reason?: 'NO_QUOTA' | 'EXHAUSTED' | 'OVERAGE_BLOCKED';
  policy?: OveragePolicy;
}

@Injectable()
export class ChannelQuotaService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async upsertAllocation(input: {
    tenantId: string;
    projectId?: string;
    channel: Channel;
    periodCapacity: number;
    periodKind?: PeriodKind;
    overagePolicy?: OveragePolicy;
    createdBy: string;
  }): Promise<QuotaAllocation> {
    if (input.periodCapacity < 0) {
      throw new BadRequestException('periodCapacity cannot be negative');
    }
    const { periodStart, periodEnd } = computePeriodBounds(input.periodKind ?? 'MONTHLY');
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO channel_quota_allocations
         (tenant_id, project_id, channel, period_capacity, period_kind,
          period_start, period_end, overage_policy, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, COALESCE($5, 'MONTHLY'), $6, $7,
               COALESCE($8, 'HARD_BLOCK'), $9::uuid)
       ON CONFLICT (tenant_id, COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid), channel)
       DO UPDATE SET
         period_capacity = EXCLUDED.period_capacity,
         period_kind     = EXCLUDED.period_kind,
         overage_policy  = EXCLUDED.overage_policy,
         updated_at      = now()`,
      input.tenantId,
      input.projectId ?? null,
      input.channel,
      input.periodCapacity,
      input.periodKind,
      periodStart,
      periodEnd,
      input.overagePolicy,
      input.createdBy,
    );
    return (await this.findAllocation({
      tenantId: input.tenantId,
      projectId: input.projectId,
      channel: input.channel,
    }))!;
  }

  async list(input: { tenantId: string; channel?: Channel }): Promise<QuotaAllocation[]> {
    const params: unknown[] = [input.tenantId];
    let chanFilter = '';
    if (input.channel) {
      params.push(input.channel);
      chanFilter = `AND channel = $${params.length}`;
    }
    const rows = await this.prisma.$queryRawUnsafe<RawAlloc[]>(
      `SELECT * FROM channel_quota_allocations
       WHERE tenant_id = $1::uuid ${chanFilter}
       ORDER BY channel, project_id NULLS FIRST`,
      ...params,
    );
    return rows.map(toAllocation);
  }

  async findAllocation(input: {
    tenantId: string;
    projectId?: string;
    channel: Channel;
  }): Promise<QuotaAllocation | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawAlloc[]>(
      `SELECT * FROM channel_quota_allocations
       WHERE tenant_id = $1::uuid AND channel = $2
         AND COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid)
             = COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`,
      input.tenantId,
      input.channel,
      input.projectId ?? null,
    );
    return row ? toAllocation(row) : null;
  }

  // ---------- Reserve hot path -------------------------------------------

  async reserve(input: {
    tenantId: string;
    projectId?: string;
    channel: Channel;
    units?: number;
  }): Promise<ReservationResult> {
    const units = input.units ?? 1;
    if (units <= 0) throw new BadRequestException('units must be > 0');

    // Find the most specific matching allocation: project-level first,
    // then tenant-wide fallback.
    type AllocRow = {
      id: string;
      period_capacity: bigint | number;
      consumed: bigint | number;
      overage_policy: OveragePolicy;
    };
    const params: unknown[] = [input.tenantId, input.channel];
    let projectClause = `AND project_id IS NULL`;
    if (input.projectId) {
      params.push(input.projectId);
      projectClause = `AND (project_id = $${params.length}::uuid OR project_id IS NULL) ORDER BY project_id NULLS LAST LIMIT 1`;
    }
    const matches = await this.prisma.$queryRawUnsafe<AllocRow[]>(
      `SELECT id, period_capacity, consumed, overage_policy
       FROM channel_quota_allocations
       WHERE tenant_id = $1::uuid AND channel = $2
         ${projectClause}`,
      ...params,
    );
    if (matches.length === 0) {
      return {
        ok: true,
        allocationId: null,
        consumed: 0,
        remaining: Number.MAX_SAFE_INTEGER,
        capacity: Number.MAX_SAFE_INTEGER,
        reason: 'NO_QUOTA',
      };
    }
    const alloc = matches[0];
    const capacity = Number(alloc.period_capacity);
    const consumed = Number(alloc.consumed);
    const ceiling = burstCeiling(capacity, alloc.overage_policy);

    if (consumed + units > ceiling) {
      return {
        ok: false,
        allocationId: alloc.id,
        consumed,
        remaining: Math.max(0, ceiling - consumed),
        capacity,
        reason: 'EXHAUSTED',
        policy: alloc.overage_policy,
      };
    }

    // Atomic increment with row-level CHECK in WHERE. If a concurrent
    // reservation pushed consumed past the ceiling, the UPDATE matches
    // zero rows and we report EXHAUSTED.
    type UpdRow = { consumed: bigint | number };
    const upd = await this.prisma.$queryRawUnsafe<UpdRow[]>(
      `UPDATE channel_quota_allocations
       SET consumed = consumed + $2,
           exhausted_at = CASE WHEN consumed + $2 >= period_capacity AND exhausted_at IS NULL THEN now() ELSE exhausted_at END,
           updated_at = now()
       WHERE id = $1::uuid AND consumed + $2 <= $3
       RETURNING consumed`,
      alloc.id,
      units,
      ceiling,
    );
    if (upd.length === 0) {
      // Lost the race.
      return {
        ok: false,
        allocationId: alloc.id,
        consumed,
        remaining: Math.max(0, ceiling - consumed),
        capacity,
        reason: 'EXHAUSTED',
        policy: alloc.overage_policy,
      };
    }
    const newConsumed = Number(upd[0].consumed);
    return {
      ok: true,
      allocationId: alloc.id,
      consumed: newConsumed,
      remaining: Math.max(0, ceiling - newConsumed),
      capacity,
      policy: alloc.overage_policy,
    };
  }

  async release(input: { allocationId: string; units: number }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE channel_quota_allocations
       SET consumed = GREATEST(0, consumed - $2),
           exhausted_at = CASE WHEN consumed - $2 < period_capacity THEN NULL ELSE exhausted_at END,
           updated_at = now()
       WHERE id = $1::uuid`,
      input.allocationId,
      input.units,
    );
  }

  // ---------- Period reset worker ----------------------------------------

  // Scheduler runs this hourly. Picks allocations whose period_end is in
  // the past and rolls them forward.
  async resetExpired(): Promise<{ reset: number }> {
    type Row = { id: string; period_kind: PeriodKind };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, period_kind FROM channel_quota_allocations
       WHERE period_kind <> 'ROLLING_30D' AND period_end <= now()
       LIMIT 500
       FOR UPDATE SKIP LOCKED`,
    );
    let reset = 0;
    for (const r of rows) {
      const { periodStart, periodEnd } = computePeriodBounds(r.period_kind);
      await this.prisma.$executeRawUnsafe(
        `UPDATE channel_quota_allocations
         SET consumed = 0,
             exhausted_at = NULL,
             period_start = $2,
             period_end = $3,
             updated_at = now()
         WHERE id = $1::uuid`,
        r.id,
        periodStart,
        periodEnd,
      );
      reset++;
    }
    // Rolling-30D handled by recomputing usage; the worker decrements
    // older days' consumption based on a tracking table (out of scope).
    return { reset };
  }

  // Tenant-wide rollup for the dashboard.
  async tenantStatus(tenantId: string): Promise<{
    channel: Channel;
    capacity: number;
    consumed: number;
    remaining: number;
    pctUsed: number;
  }[]> {
    type Row = {
      channel: Channel;
      capacity: bigint;
      consumed: bigint;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT channel,
              SUM(period_capacity)::bigint AS capacity,
              SUM(consumed)::bigint        AS consumed
       FROM channel_quota_allocations
       WHERE tenant_id = $1::uuid
       GROUP BY channel
       ORDER BY channel`,
      tenantId,
    );
    return rows.map((r) => {
      const capacity = Number(r.capacity);
      const consumed = Number(r.consumed);
      return {
        channel: r.channel,
        capacity,
        consumed,
        remaining: Math.max(0, capacity - consumed),
        pctUsed: capacity === 0 ? 0 : (consumed / capacity) * 100,
      };
    });
  }
}

// ---------- Helpers --------------------------------------------------------

function burstCeiling(capacity: number, policy: OveragePolicy): number {
  switch (policy) {
    case 'HARD_BLOCK': return capacity;
    case 'SOFT_ALERT': return Number.MAX_SAFE_INTEGER;
    case 'BURST_10': return Math.floor(capacity * 1.1);
    case 'BURST_25': return Math.floor(capacity * 1.25);
    case 'BURST_50': return Math.floor(capacity * 1.5);
  }
}

function computePeriodBounds(kind: PeriodKind): { periodStart: Date; periodEnd: Date } {
  const now = new Date();
  let start: Date;
  let end: Date;
  switch (kind) {
    case 'DAILY':
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
      break;
    case 'WEEKLY': {
      const dow = now.getUTCDay(); // 0..6
      const offset = (dow + 6) % 7; // days since Monday
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset));
      end = new Date(start.getTime() + 7 * 24 * 60 * 60 * 1000);
      break;
    }
    case 'MONTHLY':
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
      break;
    case 'ROLLING_30D':
      end = now;
      start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      break;
  }
  return { periodStart: start, periodEnd: end };
}

interface RawAlloc {
  id: string;
  tenant_id: string;
  project_id: string | null;
  channel: Channel;
  period_capacity: bigint | number;
  consumed: bigint | number;
  period_kind: PeriodKind;
  period_start: Date;
  period_end: Date;
  overage_policy: OveragePolicy;
  exhausted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toAllocation(r: RawAlloc): QuotaAllocation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    channel: r.channel,
    periodCapacity: Number(r.period_capacity),
    consumed: Number(r.consumed),
    periodKind: r.period_kind,
    periodStart: r.period_start.toISOString(),
    periodEnd: r.period_end.toISOString(),
    overagePolicy: r.overage_policy,
    exhaustedAt: r.exhausted_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

void crypto;
void NotFoundException;
