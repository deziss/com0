// Carrier-specific routing optimizer.
//
// The dispatcher needs to pick the right carrier on every send. "Right"
// is a moving target: the cheapest provider this hour might be in a
// circuit-breaker open state ten minutes from now, and a provider with
// great regional pricing might have a 0.10% bounce rate this week
// instead of the usual 0.02%.
//
// We compute a per-(channel, country, provider) score that combines
// three signals:
//
//   • cost     — wholesale + margin from the rate-card module.
//   • health   — recent success rate + p95 latency from the dispatcher
//                metrics.
//   • capacity — current provider RPS / cap (saturation %) — pick
//                someone with headroom over someone fully saturated.
//
// Score is `cost-rank * 0.5 + (1 - health) * 0.3 + saturation * 0.2`,
// lower is better. Each axis is normalised to 0..1 before the weights
// apply so adding a new axis later doesn't blow the existing tuning.

import { Injectable } from '@nestjs/common';
import { CostService } from '../cost/cost.service.js';
import type { RateChannel } from '../cost/rate-cards.js';
import { ProviderHealthService } from '../provider-health/provider-health.service.js';

export interface ProviderScore {
  channel: RateChannel;
  country: string;
  provider: string;
  // Component values (debug-friendly).
  costMicrosPerUnit: number;
  successRate1m: number;            // 0..1
  saturationPercent: number | null;
  breakerState: 'CLOSED' | 'HALF_OPEN' | 'OPEN';
  // Final score; lower is better. NaN when the provider is breaker-open.
  score: number;
  // Human-readable reason the optimizer picked or skipped.
  rationale: string;
}

export interface OptimizerResult {
  channel: RateChannel;
  country: string;
  ranked: ProviderScore[];
  recommended: string | null;
}

@Injectable()
export class RoutingOptimizerService {
  constructor(
    private readonly cost: CostService,
    private readonly health: ProviderHealthService,
  ) {}

  async rank(input: {
    tenantId: string;
    projectId: string;
    channel: RateChannel;
    country: string;
    smsBody?: string;
    voiceMinutes?: number;
  }): Promise<OptimizerResult> {
    const [estimate, healthRows] = await Promise.all([
      this.cost
        .estimate({
          tenantId: input.tenantId,
          channel: input.channel,
          countryCode: input.country,
          volume: 1,
          smsBody: input.smsBody,
          voiceMinutes: input.voiceMinutes,
        })
        .catch(() => null),
      this.health.list(input.tenantId, input.projectId).catch(() => []),
    ]);

    if (!estimate || estimate.providers.length === 0) {
      return { channel: input.channel, country: input.country, ranked: [], recommended: null };
    }

    // Index health by (channel, provider) so we can join.
    const healthByKey = new Map<string, (typeof healthRows)[number]>();
    for (const h of healthRows) {
      healthByKey.set(`${h.channel}.${h.provider}`, h);
    }

    // Normalise cost to a 0..1 rank per the volume-1 estimate.
    const sortedByCost = [...estimate.providers].sort(
      (a, b) => a.totalMicros - b.totalMicros,
    );
    const costRank = new Map<string, number>();
    sortedByCost.forEach((p, idx) => {
      costRank.set(p.provider, sortedByCost.length === 1 ? 0 : idx / (sortedByCost.length - 1));
    });

    const scored: ProviderScore[] = estimate.providers.map((p) => {
      const h = healthByKey.get(`${input.channel}.${p.provider}`);
      const successRate =
        h && h.successCount1m + h.failureCount1m > 0
          ? h.successCount1m / (h.successCount1m + h.failureCount1m)
          : 1;     // assume healthy if we have no data
      const saturation = h?.saturationPercent != null ? h.saturationPercent / 100 : 0;
      const breakerState = h?.breakerState ?? 'CLOSED';
      const cr = costRank.get(p.provider) ?? 1;

      let score: number;
      let rationale: string;

      if (breakerState === 'OPEN') {
        score = Number.POSITIVE_INFINITY;
        rationale = 'circuit breaker open — skipped';
      } else {
        score =
          cr * 0.5 +
          (1 - successRate) * 0.3 +
          Math.min(1, saturation) * 0.2 +
          (breakerState === 'HALF_OPEN' ? 0.1 : 0);
        rationale = formatRationale(cr, successRate, saturation, breakerState);
      }

      return {
        channel: input.channel,
        country: input.country,
        provider: p.provider,
        costMicrosPerUnit: p.totalMicros,
        successRate1m: successRate,
        saturationPercent: h?.saturationPercent ?? null,
        breakerState,
        score,
        rationale,
      };
    });

    scored.sort((a, b) => a.score - b.score);
    const recommended =
      scored[0] && Number.isFinite(scored[0].score) ? scored[0].provider : null;

    return {
      channel: input.channel,
      country: input.country,
      ranked: scored,
      recommended,
    };
  }
}

function formatRationale(
  costRank: number,
  successRate: number,
  saturation: number,
  breakerState: string,
): string {
  const parts: string[] = [];
  if (costRank === 0) parts.push('cheapest');
  else if (costRank < 0.34) parts.push('competitive cost');
  else if (costRank > 0.66) parts.push('expensive');

  if (successRate < 0.95) parts.push(`success rate ${Math.round(successRate * 100)}%`);
  else parts.push('healthy');

  if (saturation > 0.8) parts.push(`${Math.round(saturation * 100)}% saturated — pick again next minute`);
  else if (saturation > 0.5) parts.push(`${Math.round(saturation * 100)}% saturated`);

  if (breakerState === 'HALF_OPEN') parts.push('breaker half-open — penalised');
  return parts.join(', ');
}
