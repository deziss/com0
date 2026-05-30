// Tenant feature flags.
//
// Resolution order at evaluate time:
//   1. Per-tenant override (un-expired) → use the override value.
//   2. Otherwise, for BOOLEAN flags: deterministic bucket of the tenant
//      id into [0, 100); compare to `rollout_percentage`.
//   3. Otherwise, return the default.
//
// Bucketing uses SHA-256(tenant_id ‖ flag_key) so a single tenant
// doesn't bounce in and out as the rollout creeps up — once they're in,
// they stay in until rollout drops below their bucket.
//
// Read path is cached for 30 seconds per (tenant, flag) — every hot
// request shouldn't hit Postgres. Mutations invalidate the cache.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type FlagKind = 'BOOLEAN' | 'STRING' | 'JSON';
export type FlagState = 'ACTIVE' | 'DEPRECATED' | 'RETIRED';

export interface FeatureFlag {
  key: string;
  description: string;
  flagKind: FlagKind;
  defaultValue: string;
  rolloutPercentage: number;
  rolloutLocked: boolean;
  state: FlagState;
  createdAt: string;
  updatedAt: string;
}

export interface FlagOverride {
  id: string;
  flagKey: string;
  tenantId: string;
  value: string;
  reason: string | null;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string | null;
}

export interface ResolvedFlag {
  key: string;
  flagKind: FlagKind;
  value: string;
  resolvedBy: 'OVERRIDE' | 'ROLLOUT' | 'DEFAULT';
  state: FlagState;
}

const CACHE_TTL_MS = 30_000;

@Injectable()
export class FeatureFlagsService {
  private readonly cache = new Map<string, { value: ResolvedFlag; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Flag CRUD ---------------------------------------------------

  async createFlag(input: {
    key: string;
    description: string;
    flagKind?: FlagKind;
    defaultValue?: string;
    rolloutPercentage?: number;
  }): Promise<FeatureFlag> {
    if (!/^[a-z0-9_.-]+$/i.test(input.key)) {
      throw new BadRequestException('flag key must match [a-z0-9_.-]+');
    }
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO feature_flags
         (key, description, flag_kind, default_value, rollout_percentage)
       VALUES ($1, $2,
               COALESCE($3, 'BOOLEAN'),
               COALESCE($4, 'false'),
               COALESCE($5, 0))`,
      input.key,
      input.description,
      input.flagKind,
      input.defaultValue,
      input.rolloutPercentage,
    );
    return (await this.getFlag(input.key))!;
  }

  async setRollout(input: {
    key: string;
    rolloutPercentage: number;
  }): Promise<FeatureFlag> {
    if (input.rolloutPercentage < 0 || input.rolloutPercentage > 100) {
      throw new BadRequestException('rolloutPercentage must be 0..100');
    }
    type Row = { rollout_locked: boolean; flag_kind: FlagKind };
    const [existing] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT rollout_locked, flag_kind FROM feature_flags WHERE key = $1`,
      input.key,
    );
    if (!existing) throw new NotFoundException('flag not found');
    if (existing.rollout_locked) {
      throw new BadRequestException('rollout is locked; clear the lock before changing %');
    }
    if (existing.flag_kind !== 'BOOLEAN' && input.rolloutPercentage > 0) {
      throw new BadRequestException('percentage rollout only applies to BOOLEAN flags');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE feature_flags
       SET rollout_percentage = $2, updated_at = now()
       WHERE key = $1`,
      input.key,
      input.rolloutPercentage,
    );
    this.invalidateAll();
    return (await this.getFlag(input.key))!;
  }

  async setLocked(input: { key: string; locked: boolean }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE feature_flags SET rollout_locked = $2, updated_at = now() WHERE key = $1`,
      input.key,
      input.locked,
    );
    if (result === 0) throw new NotFoundException('flag not found');
  }

  async setState(input: { key: string; state: FlagState }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE feature_flags SET state = $2, updated_at = now() WHERE key = $1`,
      input.key,
      input.state,
    );
    if (result === 0) throw new NotFoundException('flag not found');
    this.invalidateAll();
  }

  async listFlags(): Promise<FeatureFlag[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawFlag[]>(
      `SELECT * FROM feature_flags ORDER BY key`,
    );
    return rows.map(toFlag);
  }

  async getFlag(key: string): Promise<FeatureFlag | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawFlag[]>(
      `SELECT * FROM feature_flags WHERE key = $1`,
      key,
    );
    return row ? toFlag(row) : null;
  }

  // ---------- Overrides --------------------------------------------------

  async setOverride(input: {
    flagKey: string;
    tenantId: string;
    value: string;
    reason?: string;
    expiresAt?: string;
    createdBy: string;
  }): Promise<FlagOverride> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO feature_flag_overrides
         (flag_key, tenant_id, value, reason, expires_at, created_by)
       VALUES ($1, $2::uuid, $3, $4, $5, $6::uuid)
       ON CONFLICT (flag_key, tenant_id) DO UPDATE SET
         value = EXCLUDED.value,
         reason = EXCLUDED.reason,
         expires_at = EXCLUDED.expires_at`,
      input.flagKey,
      input.tenantId,
      input.value,
      input.reason ?? null,
      input.expiresAt ? new Date(input.expiresAt) : null,
      input.createdBy,
    );
    this.invalidateTenant(input.tenantId);
    const [row] = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM feature_flag_overrides
       WHERE flag_key = $1 AND tenant_id = $2::uuid`,
      input.flagKey,
      input.tenantId,
    );
    return toOverride(row);
  }

  async clearOverride(input: { flagKey: string; tenantId: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM feature_flag_overrides
       WHERE flag_key = $1 AND tenant_id = $2::uuid`,
      input.flagKey,
      input.tenantId,
    );
    this.invalidateTenant(input.tenantId);
  }

  async listOverridesForTenant(tenantId: string): Promise<FlagOverride[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM feature_flag_overrides
       WHERE tenant_id = $1::uuid
         AND (expires_at IS NULL OR expires_at > now())
       ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toOverride);
  }

  // ---------- Resolution hot path -----------------------------------------

  async evaluate(input: { tenantId: string; key: string }): Promise<ResolvedFlag> {
    const cacheKey = `${input.tenantId}:${input.key}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const flag = await this.getFlag(input.key);
    if (!flag) {
      throw new NotFoundException(`flag "${input.key}" not registered`);
    }
    if (flag.state === 'RETIRED') {
      const resolved: ResolvedFlag = {
        key: flag.key,
        flagKind: flag.flagKind,
        value: flag.defaultValue,
        resolvedBy: 'DEFAULT',
        state: flag.state,
      };
      this.cache.set(cacheKey, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
      return resolved;
    }

    // Override?
    type OverrideRow = { value: string; expires_at: Date | null };
    const [override] = await this.prisma.$queryRawUnsafe<OverrideRow[]>(
      `SELECT value, expires_at FROM feature_flag_overrides
       WHERE flag_key = $1 AND tenant_id = $2::uuid
         AND (expires_at IS NULL OR expires_at > now())`,
      input.key,
      input.tenantId,
    );
    if (override) {
      const resolved: ResolvedFlag = {
        key: flag.key,
        flagKind: flag.flagKind,
        value: override.value,
        resolvedBy: 'OVERRIDE',
        state: flag.state,
      };
      this.cache.set(cacheKey, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
      return resolved;
    }

    // Boolean rollout?
    if (flag.flagKind === 'BOOLEAN' && flag.rolloutPercentage > 0) {
      const bucket = bucketFor(input.tenantId, flag.key);
      if (bucket < flag.rolloutPercentage) {
        const resolved: ResolvedFlag = {
          key: flag.key,
          flagKind: flag.flagKind,
          value: 'true',
          resolvedBy: 'ROLLOUT',
          state: flag.state,
        };
        this.cache.set(cacheKey, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
        return resolved;
      }
    }

    const resolved: ResolvedFlag = {
      key: flag.key,
      flagKind: flag.flagKind,
      value: flag.defaultValue,
      resolvedBy: 'DEFAULT',
      state: flag.state,
    };
    this.cache.set(cacheKey, { value: resolved, expiresAt: Date.now() + CACHE_TTL_MS });
    return resolved;
  }

  async evaluateAll(tenantId: string): Promise<Record<string, ResolvedFlag>> {
    const flags = await this.listFlags();
    const out: Record<string, ResolvedFlag> = {};
    for (const f of flags) {
      out[f.key] = await this.evaluate({ tenantId, key: f.key });
    }
    return out;
  }

  // Sweep expired overrides. Wired to the scheduler.
  async sweepExpired(): Promise<{ deleted: number }> {
    const deleted = await this.prisma.$executeRawUnsafe(
      `DELETE FROM feature_flag_overrides
       WHERE expires_at IS NOT NULL AND expires_at <= now()`,
    );
    if (deleted > 0) this.cache.clear();
    return { deleted };
  }

  // ---------- Internals ---------------------------------------------------

  private invalidateAll(): void {
    this.cache.clear();
  }

  private invalidateTenant(tenantId: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${tenantId}:`)) this.cache.delete(key);
    }
  }
}

function bucketFor(tenantId: string, flagKey: string): number {
  const hash = crypto.createHash('sha256').update(`${tenantId}|${flagKey}`).digest();
  // Take 4 bytes → 32-bit unsigned int → mod 100.
  return hash.readUInt32BE(0) % 100;
}

interface RawFlag {
  key: string;
  description: string;
  flag_kind: FlagKind;
  default_value: string;
  rollout_percentage: number;
  rollout_locked: boolean;
  state: FlagState;
  created_at: Date;
  updated_at: Date;
}

interface RawOverride {
  id: string;
  flag_key: string;
  tenant_id: string;
  value: string;
  reason: string | null;
  expires_at: Date | null;
  created_at: Date;
  created_by: string | null;
}

function toFlag(r: RawFlag): FeatureFlag {
  return {
    key: r.key,
    description: r.description,
    flagKind: r.flag_kind,
    defaultValue: r.default_value,
    rolloutPercentage: r.rollout_percentage,
    rolloutLocked: r.rollout_locked,
    state: r.state,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toOverride(r: RawOverride): FlagOverride {
  return {
    id: r.id,
    flagKey: r.flag_key,
    tenantId: r.tenant_id,
    value: r.value,
    reason: r.reason,
    expiresAt: r.expires_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    createdBy: r.created_by,
  };
}
