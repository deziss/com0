// SMS rate cards + least-cost routing (LCR).
//
// Two-layer model:
//
//   sms_rate_cards         — the source-of-truth price sheet. One row per
//                            (provider, country|mccmnc, traffic_type,
//                            direction) tuple. Time-versioned via
//                            effective_from / effective_until.
//   sms_routing_decisions  — pre-computed cheapest-provider cache per
//                            destination. Refresh() recomputes this.
//
// Resolution order for "who should send this message?":
//   1. Tenant routing override (ALLOW/DENY/PIN) — see resolveForTenant().
//   2. sms_routing_decisions cache.
//   3. (cache miss) On-demand recompute, then cache.
//
// Why we cache instead of computing on every send: production traffic is
// hundreds of thousands of msg/sec at peak; a Postgres query per send is
// not viable. The cache table is tiny (~tens of thousands of rows worst
// case) and queryable in sub-millisecond on a hot replica.
//
// Tie-break: when two providers price identically, the higher
// deliverability_hint wins. When that also ties, alphabetical (stable).

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TrafficType = 'MARKETING' | 'OTP' | 'TRANSACTIONAL' | 'ALL';
export type Direction = 'OUTBOUND' | 'INBOUND';
export type OverrideMode = 'ALLOW' | 'DENY' | 'PIN';

export interface RateCard {
  id: string;
  provider: string;
  countryCode: string | null;
  carrierMccmnc: string | null;
  trafficType: TrafficType;
  direction: Direction;
  priceMicros: number;
  currencyCode: string;
  unicodeSurchargeMicros: number;
  deliverabilityHint: number | null;
  effectiveFrom: string;
  effectiveUntil: string | null;
  source: string | null;
  notes: string | null;
  createdAt: string;
}

export interface RoutingProvider {
  provider: string;
  priceMicros: number;
  currency: string;
  deliverabilityHint: number | null;
}

export interface RoutingDecision {
  countryCode: string;
  carrierMccmnc: string;
  trafficType: TrafficType;
  providers: RoutingProvider[];
  refreshedAt: string;
}

export interface TenantOverride {
  id: string;
  tenantId: string;
  projectId: string | null;
  countryCode: string | null;
  mode: OverrideMode;
  provider: string;
  priority: number;
  reason: string | null;
  createdAt: string;
}

@Injectable()
export class SmsRateCardsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Rate-card CRUD ---------------------------------------------

  async listCards(filter: {
    provider?: string;
    countryCode?: string;
    trafficType?: TrafficType;
  } = {}): Promise<RateCard[]> {
    const params: unknown[] = [];
    const clauses: string[] = [
      `(effective_until IS NULL OR effective_until > now())`,
    ];
    if (filter.provider) {
      params.push(filter.provider);
      clauses.push(`provider = $${params.length}`);
    }
    if (filter.countryCode) {
      params.push(filter.countryCode);
      clauses.push(`country_code = $${params.length}`);
    }
    if (filter.trafficType) {
      params.push(filter.trafficType);
      clauses.push(`traffic_type = $${params.length}`);
    }
    const providerClause = filter.provider ? 'AND provider = $1' : '';
    const countryClause = filter.countryCode ? 'AND country_code = $' + (filter.provider ? 2 : 1) : '';
    const trafficClause = filter.trafficType ? 'AND traffic_type = $' + params.length : '';
    
    const rows = await this.prisma.$queryRawUnsafe<RawCard[]>(
      `SELECT * FROM sms_rate_cards
        WHERE 1=1 AND (effective_until IS NULL OR effective_until > now())
          ${providerClause}
          ${countryClause}
          ${trafficClause}
        ORDER BY country_code ASC, provider ASC, effective_from DESC
        LIMIT 1000`,
      ...params
    );
    return rows.map(toCard);
  }

  async createCard(input: {
    provider: string;
    countryCode?: string;
    carrierMccmnc?: string;
    trafficType?: TrafficType;
    direction?: Direction;
    priceMicros: number;
    currencyCode?: string;
    unicodeSurchargeMicros?: number;
    deliverabilityHint?: number;
    effectiveFrom?: string;
    effectiveUntil?: string;
    source?: string;
    notes?: string;
  }): Promise<RateCard> {
    if (!input.countryCode && !input.carrierMccmnc) {
      throw new BadRequestException('either countryCode or carrierMccmnc must be set');
    }
    if (input.priceMicros < 0) {
      throw new BadRequestException('priceMicros must be ≥ 0');
    }
    if (input.deliverabilityHint != null &&
        (input.deliverabilityHint < 0 || input.deliverabilityHint > 1)) {
      throw new BadRequestException('deliverabilityHint must be between 0 and 1');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sms_rate_cards
        (id, provider, country_code, carrier_mccmnc, traffic_type, direction,
         price_micros, currency_code, unicode_surcharge_micros,
         deliverability_hint, effective_from, effective_until, source, notes)
       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      id, input.provider,
      input.countryCode ?? null, input.carrierMccmnc ?? null,
      input.trafficType ?? 'ALL', input.direction ?? 'OUTBOUND',
      input.priceMicros, input.currencyCode ?? 'USD',
      input.unicodeSurchargeMicros ?? 0,
      input.deliverabilityHint ?? null,
      input.effectiveFrom ? new Date(input.effectiveFrom) : new Date(),
      input.effectiveUntil ? new Date(input.effectiveUntil) : null,
      input.source ?? 'manual', input.notes ?? null,
    );
    const rows = await this.prisma.$queryRawUnsafe<RawCard[]>(
      `SELECT * FROM sms_rate_cards WHERE id = $1::uuid`, id,
    );
    return toCard(rows[0]);
  }

  async expireCard(id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE sms_rate_cards SET effective_until = now()
        WHERE id = $1::uuid AND (effective_until IS NULL OR effective_until > now())`,
      id,
    );
    if (result === 0) throw new NotFoundException(`rate card ${id} not found or already expired`);
  }

  // ---------- Routing decisions (read path) -------------------------------

  async listDecisions(filter: { countryCode?: string } = {}): Promise<RoutingDecision[]> {
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (filter.countryCode) {
      params.push(filter.countryCode);
      clauses.push(`country_code = $${params.length}`);
    }
    const rows = await this.prisma.$queryRawUnsafe<RawDecision[]>(
      `SELECT * FROM sms_routing_decisions
        WHERE 1=1 ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''}
        ORDER BY country_code, carrier_mccmnc LIMIT 1000`,
      ...params
    );
    return rows.map(toDecision);
  }

  // The hot-path lookup. Dispatcher calls this for every send.
  async resolveForTenant(input: {
    tenantId: string;
    projectId?: string;
    countryCode: string;
    carrierMccmnc?: string;
    trafficType?: TrafficType;
  }): Promise<{ provider: string; priceMicros: number; currency: string } | null> {
    const trafficType = input.trafficType ?? 'ALL';
    // 1. Apply tenant override layer first.
    const overrides = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM sms_routing_overrides
        WHERE tenant_id = $1::uuid
          AND (project_id IS NULL OR project_id = $2::uuid)
          AND (country_code IS NULL OR country_code = $3)
        ORDER BY priority ASC`,
      input.tenantId, input.projectId ?? input.tenantId, input.countryCode,
    );
    // PIN beats everything.
    const pinned = overrides.find((o) => o.mode === 'PIN');
    if (pinned) {
      const rate = await this.lookupRate(pinned.provider, input.countryCode, input.carrierMccmnc, trafficType);
      return rate ?? { provider: pinned.provider, priceMicros: 0, currency: 'USD' };
    }
    const denied = new Set(overrides.filter((o) => o.mode === 'DENY').map((o) => o.provider));
    const allowed = overrides.filter((o) => o.mode === 'ALLOW').map((o) => o.provider);

    // 2. Cache lookup (try carrier-level, fall back to country).
    let decision = await this.fetchDecision(input.countryCode, input.carrierMccmnc ?? '', trafficType);
    if (!decision && input.carrierMccmnc) {
      decision = await this.fetchDecision(input.countryCode, '', trafficType);
    }
    if (!decision) return null;
    // Filter by overrides.
    let candidates = decision.providers.filter((p) => !denied.has(p.provider));
    if (allowed.length) {
      const allowSet = new Set(allowed);
      candidates = candidates.filter((p) => allowSet.has(p.provider));
    }
    if (!candidates.length) return null;
    const best = candidates[0];
    return {
      provider: best.provider,
      priceMicros: best.priceMicros,
      currency: best.currency,
    };
  }

  // ---------- Decision cache refresh (admin / cron) ----------------------

  async refresh(filter: { countryCode?: string } = {}): Promise<{ refreshed: number }> {
    const params = filter.countryCode ? [filter.countryCode] : [];
    const tuples = await this.prisma.$queryRawUnsafe<{
      country_code: string;
      carrier_mccmnc: string | null;
      traffic_type: TrafficType;
    }[]>(
      `SELECT DISTINCT COALESCE(country_code, '') AS country_code, carrier_mccmnc, traffic_type
       FROM sms_rate_cards
       WHERE (effective_until IS NULL OR effective_until > now())
         AND direction = 'OUTBOUND'
         ${filter.countryCode ? 'AND country_code = $1' : ''}`,
      ...params
    );
    let refreshed = 0;
    for (const t of tuples) {
      if (!t.country_code && !t.carrier_mccmnc) continue;
      const country = t.country_code || '';
      const mccmnc = t.carrier_mccmnc || '';
      const providers = await this.computeProvidersFor(country, mccmnc, t.traffic_type);
      if (!providers.length) continue;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO sms_routing_decisions
          (country_code, carrier_mccmnc, traffic_type, providers, refreshed_at)
         VALUES ($1, $2, $3, $4::jsonb, now())
         ON CONFLICT (country_code, carrier_mccmnc, traffic_type) DO UPDATE
           SET providers = EXCLUDED.providers, refreshed_at = now()`,
        country, mccmnc, t.traffic_type, JSON.stringify(providers),
      );
      refreshed++;
    }
    return { refreshed };
  }

  // ---------- Tenant overrides -------------------------------------------

  async listOverrides(tenantId: string): Promise<TenantOverride[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM sms_routing_overrides
        WHERE tenant_id = $1::uuid
        ORDER BY priority ASC, created_at DESC`,
      tenantId,
    );
    return rows.map(toOverride);
  }

  async createOverride(tenantId: string, input: {
    projectId?: string;
    countryCode?: string;
    mode: OverrideMode;
    provider: string;
    priority?: number;
    reason?: string;
  }): Promise<TenantOverride> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sms_routing_overrides
        (id, tenant_id, project_id, country_code, mode, provider, priority, reason)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8)`,
      id, tenantId, input.projectId ?? null,
      input.countryCode ?? null,
      input.mode, input.provider,
      input.priority ?? 100, input.reason ?? null,
    );
    const rows = await this.prisma.$queryRawUnsafe<RawOverride[]>(
      `SELECT * FROM sms_routing_overrides WHERE id = $1::uuid`, id,
    );
    return toOverride(rows[0]);
  }

  async deleteOverride(tenantId: string, id: string): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM sms_routing_overrides WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      tenantId, id,
    );
    if (result === 0) throw new NotFoundException(`override ${id} not found`);
  }

  // ---------- Helpers ----------------------------------------------------

  private async lookupRate(
    provider: string,
    countryCode: string,
    carrierMccmnc: string | undefined,
    trafficType: TrafficType,
  ): Promise<{ provider: string; priceMicros: number; currency: string } | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawCard[]>(
      `SELECT * FROM sms_rate_cards
        WHERE provider = $1
          AND direction = 'OUTBOUND'
          AND (effective_until IS NULL OR effective_until > now())
          AND (
            (carrier_mccmnc = $2 AND $2 <> '') OR
            (country_code = $3 AND carrier_mccmnc IS NULL)
          )
          AND traffic_type IN ($4, 'ALL')
        ORDER BY (carrier_mccmnc IS NOT NULL) DESC, effective_from DESC
        LIMIT 1`,
      provider, carrierMccmnc ?? '', countryCode, trafficType,
    );
    if (!rows.length) return null;
    return {
      provider,
      priceMicros: Number(rows[0].price_micros),
      currency: rows[0].currency_code,
    };
  }

  private async fetchDecision(
    countryCode: string,
    carrierMccmnc: string,
    trafficType: TrafficType,
  ): Promise<RoutingDecision | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawDecision[]>(
      `SELECT * FROM sms_routing_decisions
        WHERE country_code = $1 AND carrier_mccmnc = $2 AND traffic_type = $3`,
      countryCode, carrierMccmnc, trafficType,
    );
    if (!rows.length) {
      // Cache miss: synthesize on demand and store.
      const providers = await this.computeProvidersFor(countryCode, carrierMccmnc, trafficType);
      if (!providers.length) return null;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO sms_routing_decisions
          (country_code, carrier_mccmnc, traffic_type, providers, refreshed_at)
         VALUES ($1, $2, $3, $4::jsonb, now())
         ON CONFLICT (country_code, carrier_mccmnc, traffic_type) DO UPDATE
           SET providers = EXCLUDED.providers, refreshed_at = now()`,
        countryCode, carrierMccmnc, trafficType, JSON.stringify(providers),
      );
      return {
        countryCode, carrierMccmnc, trafficType,
        providers, refreshedAt: new Date().toISOString(),
      };
    }
    return toDecision(rows[0]);
  }

  private async computeProvidersFor(
    countryCode: string,
    carrierMccmnc: string,
    trafficType: TrafficType,
  ): Promise<RoutingProvider[]> {
    // Carrier-level beats country-level. Traffic-type-specific beats ALL.
    const cards = await this.prisma.$queryRawUnsafe<RawCard[]>(
      `SELECT DISTINCT ON (provider) *
         FROM sms_rate_cards
        WHERE direction = 'OUTBOUND'
          AND (effective_until IS NULL OR effective_until > now())
          AND traffic_type IN ($1, 'ALL')
          AND (
            (carrier_mccmnc = $2 AND $2 <> '') OR
            (country_code = $3 AND carrier_mccmnc IS NULL)
          )
        ORDER BY provider,
                 (carrier_mccmnc IS NOT NULL) DESC,
                 (traffic_type = $1) DESC,
                 effective_from DESC`,
      trafficType, carrierMccmnc, countryCode,
    );
    return cards
      .map((c) => ({
        provider: c.provider,
        priceMicros: Number(c.price_micros),
        currency: c.currency_code,
        deliverabilityHint: c.deliverability_hint == null ? null : Number(c.deliverability_hint),
      }))
      .sort((a, b) => {
        if (a.priceMicros !== b.priceMicros) return a.priceMicros - b.priceMicros;
        const da = a.deliverabilityHint ?? 0;
        const db = b.deliverabilityHint ?? 0;
        if (da !== db) return db - da;
        return a.provider.localeCompare(b.provider);
      });
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawCard {
  id: string; provider: string;
  country_code: string | null; carrier_mccmnc: string | null;
  traffic_type: TrafficType; direction: Direction;
  price_micros: bigint | number; currency_code: string;
  unicode_surcharge_micros: bigint | number;
  deliverability_hint: string | number | null;
  effective_from: Date; effective_until: Date | null;
  source: string | null; notes: string | null;
  created_at: Date;
}
function toCard(r: RawCard): RateCard {
  return {
    id: r.id, provider: r.provider,
    countryCode: r.country_code, carrierMccmnc: r.carrier_mccmnc,
    trafficType: r.traffic_type, direction: r.direction,
    priceMicros: Number(r.price_micros),
    currencyCode: r.currency_code,
    unicodeSurchargeMicros: Number(r.unicode_surcharge_micros),
    deliverabilityHint: r.deliverability_hint == null ? null : Number(r.deliverability_hint),
    effectiveFrom: r.effective_from.toISOString(),
    effectiveUntil: r.effective_until?.toISOString() ?? null,
    source: r.source, notes: r.notes,
    createdAt: r.created_at.toISOString(),
  };
}

interface RawDecision {
  country_code: string; carrier_mccmnc: string;
  traffic_type: TrafficType;
  providers: RoutingProvider[]; refreshed_at: Date;
}
function toDecision(r: RawDecision): RoutingDecision {
  return {
    countryCode: r.country_code,
    carrierMccmnc: r.carrier_mccmnc,
    trafficType: r.traffic_type,
    providers: r.providers ?? [],
    refreshedAt: r.refreshed_at.toISOString(),
  };
}

interface RawOverride {
  id: string; tenant_id: string; project_id: string | null;
  country_code: string | null; mode: OverrideMode;
  provider: string; priority: number; reason: string | null;
  created_at: Date;
}
function toOverride(r: RawOverride): TenantOverride {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    countryCode: r.country_code, mode: r.mode,
    provider: r.provider, priority: r.priority, reason: r.reason,
    createdAt: r.created_at.toISOString(),
  };
}
