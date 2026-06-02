// Geo-fenced send enforcement.
//
// Sanctions, carrier policies, and tenant-level DPA constraints all
// reduce to "should this (sender country, recipient country, channel)
// combination be allowed to send?". This service centralizes the
// answer.
//
// Two layers:
//   • GLOBAL fences — sanctions (Cuba/Iran/NK/Syria/Crimea) — apply to
//     every tenant; can't be overridden.
//   • TENANT fences — per-customer allowlist/denylist, e.g. an EU-only
//     tenant locks recipients to EU country codes.
//
// `evaluate(...)` is the hot-path call from the messaging pipeline. The
// result is logged to `geo_fence_decisions` so we have auditable evidence
// of every block — required by OFAC/EAR compliance.
//
// Performance: we cache the rule set in-memory with a 60-second TTL so a
// per-send call doesn't hit Postgres. Cache invalidates on any mutation.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type FenceScope = 'GLOBAL' | 'TENANT';
export type FenceKind = 'BLOCK' | 'ALLOWLIST_ONLY';
export type FenceCategory = 'SANCTIONS' | 'CARRIER_POLICY' | 'TENANT_POLICY' | 'DPA' | 'OTHER';
export type Decision = 'ALLOW' | 'BLOCK' | 'ALLOWLIST_REJECT';

export interface GeoFence {
  id: string;
  tenantId: string | null;
  name: string;
  scope: FenceScope;
  ruleKind: FenceKind;
  channels: string[];
  countries: string[];
  regions: string[];
  senderCountries: string[] | null;
  reason: string;
  category: FenceCategory;
  enabled: boolean;
  overrideUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EvaluationInput {
  tenantId: string;
  messageId?: string;
  channel: string;
  senderCountry?: string;
  recipientCountry: string;
  recipientRegion?: string;
}

export interface EvaluationResult {
  decision: Decision;
  fenceId: string | null;
  reason: string | null;
}

const CACHE_TTL_MS = 60_000;

@Injectable()
export class GeoFenceService {
  // Cache: tenantId | 'GLOBAL' → (rules, expiresAt)
  private readonly cache = new Map<string, { rules: GeoFence[]; expiresAt: number }>();

  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async createFence(input: {
    tenantId: string | null;
    name: string;
    scope: FenceScope;
    ruleKind: FenceKind;
    channels?: string[];
    countries?: string[];
    regions?: string[];
    senderCountries?: string[];
    reason: string;
    category: FenceCategory;
    createdBy: string;
  }): Promise<GeoFence> {
    if (input.scope === 'GLOBAL' && input.tenantId !== null) {
      throw new BadRequestException('GLOBAL scope must omit tenantId');
    }
    if (input.scope === 'TENANT' && !input.tenantId) {
      throw new BadRequestException('TENANT scope requires tenantId');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO geo_fences
         (id, tenant_id, name, scope, rule_kind, channels, countries, regions,
          sender_countries, reason, category, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5,
               COALESCE($6::text[], ARRAY['*']),
               COALESCE($7::text[], ARRAY[]::TEXT[]),
               COALESCE($8::text[], ARRAY[]::TEXT[]),
               $9::text[], $10, $11, $12::uuid)`,
      id,
      input.tenantId,
      input.name,
      input.scope,
      input.ruleKind,
      input.channels,
      input.countries?.map((c) => c.toUpperCase()),
      input.regions,
      input.senderCountries?.map((c) => c.toUpperCase()),
      input.reason,
      input.category,
      input.createdBy,
    );
    this.invalidateCache(input.tenantId);
    const [row] = await this.prisma.$queryRawUnsafe<RawFence[]>(
      `SELECT * FROM geo_fences WHERE id = $1::uuid`,
      id,
    );
    return toFence(row);
  }

  async setEnabled(input: {
    tenantId: string | null;
    fenceId: string;
    enabled: boolean;
  }): Promise<void> {
    let result: number;
    if (input.tenantId) {
      result = await this.prisma.$executeRawUnsafe(
        `UPDATE geo_fences SET enabled = $2, updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $3::uuid`,
        input.fenceId,
        input.enabled,
        input.tenantId,
      );
    } else {
      result = await this.prisma.$executeRawUnsafe(
        `UPDATE geo_fences SET enabled = $2, updated_at = now()
         WHERE id = $1::uuid AND tenant_id IS NULL`,
        input.fenceId,
        input.enabled,
      );
    }
    if (result === 0) throw new NotFoundException('fence not found');
    this.invalidateCache(input.tenantId);
  }

  async setOverride(input: {
    tenantId: string;
    fenceId: string;
    overrideUntil: string | null;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE geo_fences
       SET override_until = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.fenceId,
      input.tenantId,
      input.overrideUntil ? new Date(input.overrideUntil) : null,
    );
    if (result === 0) throw new NotFoundException('fence not found');
    this.invalidateCache(input.tenantId);
  }

  async list(tenantId: string | null): Promise<GeoFence[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawFence[]>(
      tenantId
        ? `SELECT * FROM geo_fences WHERE tenant_id = $1::uuid OR scope = 'GLOBAL' ORDER BY scope DESC, created_at DESC`
        : `SELECT * FROM geo_fences WHERE scope = 'GLOBAL' ORDER BY created_at DESC`,
      ...(tenantId ? [tenantId] : []),
    );
    return rows.map(toFence);
  }

  // ---------- Hot path ----------------------------------------------------

  async evaluate(input: EvaluationInput): Promise<EvaluationResult> {
    const recipientCC = input.recipientCountry?.toUpperCase();
    const senderCC = input.senderCountry?.toUpperCase();
    const channel = input.channel;

    const rules = await this.getActiveRulesFor(input.tenantId);

    // GLOBAL first, then TENANT — fail closed: any block wins.
    for (const fence of rules) {
      if (!matchesChannel(fence, channel)) continue;
      const senderMatches = !fence.senderCountries || (senderCC && fence.senderCountries.includes(senderCC));
      if (!senderMatches) continue;

      if (fence.ruleKind === 'BLOCK') {
        const countryMatch = fence.countries.includes(recipientCC);
        const regionMatch =
          input.recipientRegion && fence.regions.length > 0
            ? fence.regions.includes(input.recipientRegion)
            : false;
        if (countryMatch || regionMatch) {
          return this.logDecision({
            input,
            fence,
            decision: 'BLOCK',
          });
        }
      } else if (fence.ruleKind === 'ALLOWLIST_ONLY') {
        const inAllow = fence.countries.includes(recipientCC);
        if (!inAllow) {
          return this.logDecision({ input, fence, decision: 'ALLOWLIST_REJECT' });
        }
      }
    }

    return this.logDecision({ input, fence: null, decision: 'ALLOW' });
  }

  // ---------- Read --------------------------------------------------------

  async recentDecisions(input: {
    tenantId: string;
    decisionFilter?: Decision;
    limit?: number;
  }): Promise<{
    id: string;
    fenceId: string | null;
    senderCountry: string | null;
    recipientCountry: string | null;
    channel: string;
    decision: Decision;
    reason: string | null;
    decidedAt: string;
  }[]> {
    const limit = Math.min(input.limit ?? 200, 1000);
    const params: unknown[] = [input.tenantId, limit];
    let decisionFilter = '';
    if (input.decisionFilter) {
      params.push(input.decisionFilter);
      decisionFilter = `AND decision = $${params.length}`;
    }
    type Row = {
      id: string;
      fence_id: string | null;
      sender_country: string | null;
      recipient_country: string | null;
      channel: string;
      decision: Decision;
      reason: string | null;
      decided_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, fence_id, sender_country, recipient_country, channel, decision, reason, decided_at
       FROM geo_fence_decisions
       WHERE tenant_id = $1::uuid ${decisionFilter}
       ORDER BY decided_at DESC
       LIMIT $2`,
      ...params,
    );
    return rows.map((r) => ({
      id: r.id,
      fenceId: r.fence_id,
      senderCountry: r.sender_country,
      recipientCountry: r.recipient_country,
      channel: r.channel,
      decision: r.decision,
      reason: r.reason,
      decidedAt: r.decided_at.toISOString(),
    }));
  }

  // ---------- Internals ---------------------------------------------------

  private async getActiveRulesFor(tenantId: string): Promise<GeoFence[]> {
    const tenantCacheKey = `t:${tenantId}`;
    const globalCacheKey = 'GLOBAL';
    const now = Date.now();
    let tenantCached = this.cache.get(tenantCacheKey);
    if (!tenantCached || tenantCached.expiresAt <= now) {
      const rows = await this.prisma.$queryRawUnsafe<RawFence[]>(
        `SELECT * FROM geo_fences
         WHERE tenant_id = $1::uuid
           AND enabled = TRUE
           AND (override_until IS NULL OR override_until <= now())
         ORDER BY created_at`,
        tenantId,
      );
      tenantCached = { rules: rows.map(toFence), expiresAt: now + CACHE_TTL_MS };
      this.cache.set(tenantCacheKey, tenantCached);
    }
    let globalCached = this.cache.get(globalCacheKey);
    if (!globalCached || globalCached.expiresAt <= now) {
      const rows = await this.prisma.$queryRawUnsafe<RawFence[]>(
        `SELECT * FROM geo_fences
         WHERE scope = 'GLOBAL'
           AND enabled = TRUE
           AND (override_until IS NULL OR override_until <= now())
         ORDER BY created_at`,
      );
      globalCached = { rules: rows.map(toFence), expiresAt: now + CACHE_TTL_MS };
      this.cache.set(globalCacheKey, globalCached);
    }
    // GLOBAL evaluated first — sanctions win over tenant policy.
    return [...globalCached.rules, ...tenantCached.rules];
  }

  private invalidateCache(tenantId: string | null): void {
    if (tenantId === null) {
      this.cache.delete('GLOBAL');
    } else {
      this.cache.delete(`t:${tenantId}`);
    }
  }

  private async logDecision(input: {
    input: EvaluationInput;
    fence: GeoFence | null;
    decision: Decision;
  }): Promise<EvaluationResult> {
    const reason = input.fence?.reason ?? null;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO geo_fence_decisions
         (tenant_id, message_id, fence_id, sender_country, recipient_country,
          recipient_region, channel, decision, reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9)`,
      input.input.tenantId,
      input.input.messageId ?? null,
      input.fence?.id ?? null,
      input.input.senderCountry?.toUpperCase() ?? null,
      input.input.recipientCountry?.toUpperCase() ?? null,
      input.input.recipientRegion ?? null,
      input.input.channel,
      input.decision,
      reason,
    );
    return { decision: input.decision, fenceId: input.fence?.id ?? null, reason };
  }
}

function matchesChannel(fence: GeoFence, channel: string): boolean {
  return fence.channels.includes('*') || fence.channels.includes(channel);
}

interface RawFence {
  id: string;
  tenant_id: string | null;
  name: string;
  scope: FenceScope;
  rule_kind: FenceKind;
  channels: string[];
  countries: string[];
  regions: string[];
  sender_countries: string[] | null;
  reason: string;
  category: FenceCategory;
  enabled: boolean;
  override_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toFence(r: RawFence): GeoFence {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    name: r.name,
    scope: r.scope,
    ruleKind: r.rule_kind,
    channels: r.channels,
    countries: r.countries,
    regions: r.regions,
    senderCountries: r.sender_countries,
    reason: r.reason,
    category: r.category,
    enabled: r.enabled,
    overrideUntil: r.override_until?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
