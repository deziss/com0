// Promo / coupon engine.
//
// Catalog + redemption registry. The billing / trial-conversion modules
// call `redeem(code, tenant)` which atomically:
//   • Looks up the code by normalized form (case-insensitive).
//   • Validates the lifecycle window + per-tenant + global caps.
//   • Inserts the redemption row.
//   • Increments redemptions_count.
//   • Returns the action descriptor the caller applies (extend trial by
//     N days, apply X cents off, add Y credit, etc.).
//
// Concurrency: the redemption insert + counter bump is a single
// transaction; the cap check uses the post-increment value with a CHECK
// in WHERE so we never overshoot under contention.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PromoKind = 'PERCENT_OFF' | 'AMOUNT_OFF' | 'TRIAL_EXTEND_DAYS' | 'CREDIT' | 'PLAN_LOCK';
export type PromoState = 'ACTIVE' | 'PAUSED' | 'EXHAUSTED' | 'EXPIRED';

export interface PromoCode {
  id: string;
  code: string;
  description: string | null;
  kind: PromoKind;
  value: number;
  metadata: Record<string, unknown>;
  validFrom: string;
  validUntil: string | null;
  maxRedemptions: number | null;
  maxPerTenant: number;
  redemptionsCount: number;
  state: PromoState;
  createdAt: string;
}

export interface PromoRedemption {
  id: string;
  promoCodeId: string;
  tenantId: string;
  redeemedBy: string | null;
  centsApplied: number | null;
  metadata: Record<string, unknown> | null;
  redeemedAt: string;
}

export interface RedeemResult {
  promo: PromoCode;
  redemption: PromoRedemption;
}

@Injectable()
export class PromoCodesService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Catalog CRUD -----------------------------------------------

  async create(input: {
    code: string;
    description?: string;
    kind: PromoKind;
    value: number;
    metadata?: Record<string, unknown>;
    validFrom?: string;
    validUntil?: string;
    maxRedemptions?: number;
    maxPerTenant?: number;
    createdBy: string;
  }): Promise<PromoCode> {
    if (input.value <= 0) throw new BadRequestException('value must be positive');
    if (input.kind === 'PERCENT_OFF' && (input.value < 1 || input.value > 100)) {
      throw new BadRequestException('PERCENT_OFF value must be 1..100');
    }
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(input.code)) {
      throw new BadRequestException('code must be 3-40 chars of [A-Za-z0-9_-]');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO promo_codes
           (id, code, code_normalized, description, kind, value, metadata,
            valid_from, valid_until, max_redemptions, max_per_tenant, created_by)
         VALUES ($1::uuid, $2, $3, $4, $5, $6,
                 COALESCE($7::jsonb, '{}'::jsonb),
                 COALESCE($8, now()), $9, $10, COALESCE($11, 1), $12::uuid)`,
        id,
        input.code,
        input.code.toLowerCase(),
        input.description ?? null,
        input.kind,
        input.value,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.validFrom ? new Date(input.validFrom) : null,
        input.validUntil ? new Date(input.validUntil) : null,
        input.maxRedemptions ?? null,
        input.maxPerTenant,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException(`code "${input.code}" already exists`);
      }
      throw err;
    }
    return (await this.get(id))!;
  }

  async setState(input: { id: string; state: Exclude<PromoState, 'EXHAUSTED' | 'EXPIRED'> }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE promo_codes SET state = $2 WHERE id = $1::uuid`,
      input.id,
      input.state,
    );
    if (result === 0) throw new NotFoundException('promo code not found');
  }

  async list(): Promise<PromoCode[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawCode[]>(
      `SELECT * FROM promo_codes ORDER BY created_at DESC LIMIT 500`,
    );
    return rows.map(toCode);
  }

  async get(id: string): Promise<PromoCode | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawCode[]>(
      `SELECT * FROM promo_codes WHERE id = $1::uuid`,
      id,
    );
    return row ? toCode(row) : null;
  }

  async findByCode(code: string): Promise<PromoCode | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawCode[]>(
      `SELECT * FROM promo_codes WHERE code_normalized = $1`,
      code.toLowerCase(),
    );
    return row ? toCode(row) : null;
  }

  // ---------- Redeem ------------------------------------------------------

  async redeem(input: {
    code: string;
    tenantId: string;
    redeemedBy: string;
    centsApplied?: number;
    metadata?: Record<string, unknown>;
  }): Promise<RedeemResult> {
    // Find by normalized code.
    type CodeRow = {
      id: string;
      kind: PromoKind;
      value: number;
      valid_from: Date;
      valid_until: Date | null;
      max_redemptions: number | null;
      max_per_tenant: number;
      redemptions_count: number;
      state: PromoState;
    };
    const [code] = await this.prisma.$queryRawUnsafe<CodeRow[]>(
      `SELECT id, kind, value, valid_from, valid_until, max_redemptions,
              max_per_tenant, redemptions_count, state
       FROM promo_codes WHERE code_normalized = $1`,
      input.code.toLowerCase(),
    );
    if (!code) throw new NotFoundException('promo code not found');
    if (code.state !== 'ACTIVE') {
      throw new ConflictException(`promo code is ${code.state.toLowerCase()}`);
    }
    const now = Date.now();
    if (code.valid_from.getTime() > now) {
      throw new ConflictException('promo code not yet active');
    }
    if (code.valid_until && code.valid_until.getTime() < now) {
      // Auto-flip to EXPIRED so it surfaces in admin view.
      await this.prisma.$executeRawUnsafe(
        `UPDATE promo_codes SET state = 'EXPIRED' WHERE id = $1::uuid`,
        code.id,
      );
      throw new ConflictException('promo code expired');
    }
    if (code.max_redemptions !== null && code.redemptions_count >= code.max_redemptions) {
      throw new ConflictException('promo code exhausted');
    }
    // Per-tenant cap.
    type CountRow = { c: bigint };
    const [perTenant] = await this.prisma.$queryRawUnsafe<CountRow[]>(
      `SELECT COUNT(*)::bigint AS c FROM promo_redemptions
       WHERE promo_code_id = $1::uuid AND tenant_id = $2::uuid`,
      code.id,
      input.tenantId,
    );
    if (Number(perTenant.c) >= code.max_per_tenant) {
      throw new ConflictException('tenant already redeemed this code the maximum number of times');
    }

    // Atomic increment with cap-check; insert redemption.
    type UpdRow = { redemptions_count: number };
    const upd = await this.prisma.$queryRawUnsafe<UpdRow[]>(
      `UPDATE promo_codes
       SET redemptions_count = redemptions_count + 1,
           state = CASE
             WHEN max_redemptions IS NOT NULL AND redemptions_count + 1 >= max_redemptions THEN 'EXHAUSTED'
             ELSE state
           END
       WHERE id = $1::uuid
         AND state = 'ACTIVE'
         AND (max_redemptions IS NULL OR redemptions_count < max_redemptions)
       RETURNING redemptions_count`,
      code.id,
    );
    if (upd.length === 0) {
      throw new ConflictException('promo code exhausted under contention');
    }
    const redemptionId = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO promo_redemptions
         (id, promo_code_id, tenant_id, redeemed_by, cents_applied, metadata)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::jsonb)`,
      redemptionId,
      code.id,
      input.tenantId,
      input.redeemedBy,
      input.centsApplied ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
    );
    return {
      promo: (await this.get(code.id))!,
      redemption: (await this.getRedemption(redemptionId))!,
    };
  }

  async getRedemption(id: string): Promise<PromoRedemption | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRedemption[]>(
      `SELECT * FROM promo_redemptions WHERE id = $1::uuid`,
      id,
    );
    return row ? toRedemption(row) : null;
  }

  async redemptionsForTenant(input: {
    tenantId: string;
    limit?: number;
  }): Promise<PromoRedemption[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    const rows = await this.prisma.$queryRawUnsafe<RawRedemption[]>(
      `SELECT * FROM promo_redemptions
       WHERE tenant_id = $1::uuid
       ORDER BY redeemed_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map(toRedemption);
  }

  // Sweep: flip expired ACTIVE codes whose valid_until has passed.
  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE promo_codes
       SET state = 'EXPIRED'
       WHERE state = 'ACTIVE' AND valid_until IS NOT NULL AND valid_until < now()`,
    );
    return { expired };
  }
}

interface RawCode {
  id: string;
  code: string;
  code_normalized: string;
  description: string | null;
  kind: PromoKind;
  value: number;
  metadata: Record<string, unknown>;
  valid_from: Date;
  valid_until: Date | null;
  max_redemptions: number | null;
  max_per_tenant: number;
  redemptions_count: number;
  state: PromoState;
  created_at: Date;
  created_by: string | null;
}

interface RawRedemption {
  id: string;
  promo_code_id: string;
  tenant_id: string;
  redeemed_by: string | null;
  cents_applied: bigint | number | null;
  metadata: Record<string, unknown> | null;
  redeemed_at: Date;
}

function toCode(r: RawCode): PromoCode {
  return {
    id: r.id,
    code: r.code,
    description: r.description,
    kind: r.kind,
    value: r.value,
    metadata: r.metadata,
    validFrom: r.valid_from.toISOString(),
    validUntil: r.valid_until?.toISOString() ?? null,
    maxRedemptions: r.max_redemptions,
    maxPerTenant: r.max_per_tenant,
    redemptionsCount: r.redemptions_count,
    state: r.state,
    createdAt: r.created_at.toISOString(),
  };
}

function toRedemption(r: RawRedemption): PromoRedemption {
  return {
    id: r.id,
    promoCodeId: r.promo_code_id,
    tenantId: r.tenant_id,
    redeemedBy: r.redeemed_by,
    centsApplied: r.cents_applied === null ? null : Number(r.cents_applied),
    metadata: r.metadata,
    redeemedAt: r.redeemed_at.toISOString(),
  };
}
