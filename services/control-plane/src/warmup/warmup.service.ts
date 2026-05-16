// Sender warm-up scheduler.
//
// New email-sending domains (and to a lesser extent, new SMS short
// codes) need to ramp send volume gradually so the receiving side
// gives the IP / domain a clean reputation. Blast 50k cold sends from
// a new domain on day 1 and Gmail will rate-limit you for a month.
//
// We codify the standard 30-day curve email-deliverability folks
// publish: ~50/day on day 1 doubling roughly every 3 days, capped to
// the customer's plan.
//
// The dispatcher consumes `dailyCap` per (sender, day). When the cap
// is hit, additional sends are deferred to the next UTC day. Existing
// scheduled-for messages stay in queue but are pushed back if needed.
//
// Operators can pause / accelerate / reset the curve from the
// dashboard. Resetting back to day 1 is a panic button if reputation
// signals tank mid-warmup.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

const DEFAULT_CURVE: number[] = [
  // Standard warmup curve (capped daily volumes by warmup-day index).
  // Day 1, 2, 3 …
  50, 100, 200, 400, 800, 1500, 2500, 4000, 6000, 8000,
  10_000, 13_000, 16_000, 20_000, 25_000, 30_000, 36_000, 42_000, 50_000, 58_000,
  66_000, 75_000, 85_000, 95_000, 110_000, 125_000, 140_000, 160_000, 180_000, 200_000,
];

export interface WarmupPlan {
  senderId: string;
  identifier: string;
  channel: string;
  status: 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'COMPLETED';
  day: number;                 // 1-based; day 1 = first day of warmup
  dailyCap: number;
  sentToday: number;
  remainingToday: number;
  startedAt: string | null;
  expectedCompleteAt: string | null;
  // Customer override for the cap on plan-tier-specific limits.
  ceilingOverride: number | null;
}

@Injectable()
export class WarmupService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Plan reads -------------------------------------------------

  async getPlan(tenantId: string, senderId: string): Promise<WarmupPlan> {
    type Row = { id: string; address: string; kind: string; config_json: unknown };
    const [sender] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, address, kind, config_json FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      senderId, tenantId,
    );
    if (!sender) throw new NotFoundException('sender not found');
    const senderChannel = sender.kind.split('_')[0]!;

    const lifecycle = (sender.config_json ?? {}) as Record<string, unknown>;
    const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
    const status = (warmup.status as WarmupPlan['status']) ?? 'INACTIVE';
    const ceilingOverride =
      typeof warmup.ceilingOverride === 'number' ? (warmup.ceilingOverride as number) : null;
    const startedAtIso = typeof warmup.startedAt === 'string' ? warmup.startedAt : null;

    if (!startedAtIso || status === 'INACTIVE') {
      return {
        senderId: sender.id,
        identifier: sender.address,
        channel: senderChannel,
        status: 'INACTIVE',
        day: 0,
        dailyCap: 0,
        sentToday: 0,
        remainingToday: 0,
        startedAt: null,
        expectedCompleteAt: null,
        ceilingOverride,
      };
    }

    const day = computeDay(new Date(startedAtIso));
    const baseCap = capForDay(day);
    const dailyCap = ceilingOverride !== null ? Math.min(baseCap, ceilingOverride) : baseCap;
    const sentToday = await this.countSentToday(sender.id);
    const remainingToday = Math.max(0, dailyCap - sentToday);

    const expectedComplete = new Date(startedAtIso);
    expectedComplete.setUTCDate(expectedComplete.getUTCDate() + DEFAULT_CURVE.length);

    return {
      senderId: sender.id,
      identifier: sender.identifier,
      channel: sender.channel,
      status: status === 'ACTIVE' && day > DEFAULT_CURVE.length ? 'COMPLETED' : status,
      day: Math.min(day, DEFAULT_CURVE.length),
      dailyCap,
      sentToday,
      remainingToday,
      startedAt: startedAtIso,
      expectedCompleteAt: expectedComplete.toISOString(),
      ceilingOverride,
    };
  }

  // ---------- Lifecycle controls ----------------------------------------

  async start(tenantId: string, senderId: string, ceilingOverride?: number): Promise<WarmupPlan> {
    return this.updateLifecycle(tenantId, senderId, (lifecycle) => {
      const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
      if (warmup.status === 'ACTIVE') {
        throw new BadRequestException('warmup already active; pause or reset first');
      }
      lifecycle.warmup = {
        ...warmup,
        status: 'ACTIVE',
        startedAt: warmup.startedAt ?? new Date().toISOString(),
        ...(ceilingOverride !== undefined ? { ceilingOverride } : {}),
      };
      return lifecycle;
    });
  }

  async pause(tenantId: string, senderId: string): Promise<WarmupPlan> {
    return this.updateLifecycle(tenantId, senderId, (lifecycle) => {
      const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
      lifecycle.warmup = { ...warmup, status: 'PAUSED' };
      return lifecycle;
    });
  }

  async resume(tenantId: string, senderId: string): Promise<WarmupPlan> {
    return this.updateLifecycle(tenantId, senderId, (lifecycle) => {
      const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
      // Resuming preserves the original startedAt — pause time counted
      // against the day index. If reputation tanked during the pause,
      // operators should reset() instead.
      lifecycle.warmup = { ...warmup, status: 'ACTIVE' };
      return lifecycle;
    });
  }

  // Reset is the panic button: rewinds the curve to day 1 and pauses.
  // Customers reset when bounce/complaint signals spike mid-warmup so
  // they can stop sending, re-validate DKIM/DMARC, and start over.
  async reset(tenantId: string, senderId: string): Promise<WarmupPlan> {
    return this.updateLifecycle(tenantId, senderId, (lifecycle) => {
      const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
      lifecycle.warmup = {
        ...warmup,
        status: 'PAUSED',
        startedAt: new Date().toISOString(),
      };
      return lifecycle;
    });
  }

  async setCeiling(tenantId: string, senderId: string, ceiling: number | null): Promise<WarmupPlan> {
    if (ceiling !== null && (ceiling < 1 || ceiling > 10_000_000)) {
      throw new BadRequestException('ceiling must be between 1 and 10 million');
    }
    return this.updateLifecycle(tenantId, senderId, (lifecycle) => {
      const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
      lifecycle.warmup = {
        ...warmup,
        ceilingOverride: ceiling,
      };
      return lifecycle;
    });
  }

  // ---------- Hot path ---------------------------------------------------
  //
  // Dispatcher calls this before every queued send. Returns the cap +
  // remaining today so the dispatcher can either send immediately, defer
  // to UTC tomorrow, or proceed without warmup constraints.

  async checkCap(senderId: string): Promise<{ allowed: boolean; remainingToday: number; dailyCap: number; status: string }> {
    const rows = await this.prisma.$queryRawUnsafe<{ config_json: unknown }[]>(
      `SELECT config_json FROM sender_identities WHERE id = $1::uuid LIMIT 1`,
      senderId,
    );
    const sender = rows[0];
    if (!sender) return { allowed: true, remainingToday: Number.MAX_SAFE_INTEGER, dailyCap: 0, status: 'INACTIVE' };
    const lifecycle = (sender.config_json ?? {}) as Record<string, unknown>;
    const warmup = (lifecycle.warmup ?? {}) as Record<string, unknown>;
    const status = (warmup.status as string) ?? 'INACTIVE';
    if (status === 'INACTIVE' || status === 'COMPLETED') {
      return { allowed: true, remainingToday: Number.MAX_SAFE_INTEGER, dailyCap: 0, status };
    }
    if (status === 'PAUSED') {
      return { allowed: false, remainingToday: 0, dailyCap: 0, status };
    }
    const day = computeDay(new Date(warmup.startedAt as string));
    const baseCap = capForDay(day);
    const ceiling =
      typeof warmup.ceilingOverride === 'number' ? (warmup.ceilingOverride as number) : null;
    const dailyCap = ceiling !== null ? Math.min(baseCap, ceiling) : baseCap;
    const sentToday = await this.countSentToday(senderId);
    const remaining = Math.max(0, dailyCap - sentToday);
    return { allowed: remaining > 0, remainingToday: remaining, dailyCap, status };
  }

  // ---------- Internals --------------------------------------------------

  private async countSentToday(senderId: string): Promise<number> {
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    type Row = { count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count
       FROM messages
       WHERE sender_identity_id = $1::uuid
         AND direction = 'OUTBOUND'
         AND created_at >= $2::timestamptz`,
      senderId,
      start,
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async updateLifecycle(
    tenantId: string,
    senderId: string,
    transform: (lifecycle: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<WarmupPlan> {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; config_json: unknown }[]>(
      `SELECT id, config_json FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      senderId, tenantId,
    );
    const sender = rows[0];
    if (!sender) throw new NotFoundException('sender not found');
    const lifecycle = (sender.config_json ?? {}) as Record<string, unknown>;
    const next = transform(lifecycle);
    await this.prisma.$executeRawUnsafe(
      `UPDATE sender_identities SET config_json = $2::jsonb, updated_at = now() WHERE id = $1::uuid`,
      senderId,
      JSON.stringify(next),
    );
    return this.getPlan(tenantId, senderId);
  }
}

// ---------- Helpers --------------------------------------------------------

function computeDay(startedAt: Date): number {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const start = new Date(startedAt);
  start.setUTCHours(0, 0, 0, 0);
  const diff = today.getTime() - start.getTime();
  return 1 + Math.max(0, Math.floor(diff / (24 * 60 * 60 * 1000)));
}

function capForDay(day: number): number {
  if (day <= 0) return 0;
  if (day > DEFAULT_CURVE.length) return Number.MAX_SAFE_INTEGER;
  return DEFAULT_CURVE[day - 1];
}
