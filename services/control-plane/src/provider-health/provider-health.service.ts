// Provider rate-limit + circuit breaker dashboard.
//
// Each Go dispatcher exports two metrics per (provider, channel) it
// talks to:
//
//   • rps  — actual requests per second over the last minute (Prometheus
//     counter with rate())
//   • breaker_state — 0 closed, 1 half-open, 2 open
//
// We aggregate those across all dispatcher pods + report them along
// with the published rate caps from the rate-card module so the
// dashboard renders headroom: "Twilio US-SMS: 450 rps observed of
// 500 rps limit — 90% saturated".
//
// The data lives in Prometheus, not Postgres — we hit the Prom HTTP
// API on each request. Cached in-process for 10s so a refresh-mash
// doesn't stampede the metrics endpoint.

import { Injectable } from '@nestjs/common';

export type ProviderState = 'CLOSED' | 'HALF_OPEN' | 'OPEN';

export interface ProviderHealthRow {
  channel: string;
  provider: string;
  observedRps: number;
  capRps: number | null;
  saturationPercent: number | null;
  breakerState: ProviderState;
  errorRate1m: number;
  successCount1m: number;
  failureCount1m: number;
  lastCircuitFlipAt: string | null;
}

interface CacheEntry {
  rows: ProviderHealthRow[];
  expiresAt: number;
}

const PROVIDER_RPS_CAPS: Record<string, number> = {
  // Conservative public caps. Per-account quotas are higher; this is
  // what we honor by default to avoid trip-wires on shared accounts.
  'EMAIL.ses': 14,
  'EMAIL.sendgrid': 100,
  'EMAIL.mailgun': 50,
  'EMAIL.postmark': 10,
  'SMS.twilio': 500,
  'SMS.vonage': 75,
  'SMS.plivo': 75,
  'SMS.messagebird': 50,
  'SMS.gupshup': 30,
  'SMS.msg91': 30,
  'WHATSAPP.meta': 80,
  'WHATSAPP.360dialog': 50,
  'PUSH.fcm': 600,
  'PUSH.apns': 9000,
  'VOICE.twilio': 30,
  'VOICE.telnyx': 30,
};

@Injectable()
export class ProviderHealthService {
  private cache = new Map<string, CacheEntry>();

  async list(tenantId: string, projectId: string): Promise<ProviderHealthRow[]> {
    const key = `${tenantId}:${projectId}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.rows;
    }
    const rows = await this.fetch(tenantId, projectId);
    this.cache.set(key, { rows, expiresAt: Date.now() + 10_000 });
    return rows;
  }

  // ---------- Internals --------------------------------------------------

  private async fetch(tenantId: string, projectId: string): Promise<ProviderHealthRow[]> {
    const promBase = process.env.PROMETHEUS_URL ?? 'http://prometheus:9090';
    const labelsFilter = `tenant_id="${tenantId}",project_id="${projectId}"`;
    const queries: { name: string; query: string }[] = [
      {
        name: 'rps',
        query: `sum by (channel, provider) (rate(com0_dispatcher_requests_total{${labelsFilter}}[1m]))`,
      },
      {
        name: 'errors',
        query: `sum by (channel, provider) (rate(com0_dispatcher_failures_total{${labelsFilter}}[1m]))`,
      },
      {
        name: 'success_count',
        query: `sum by (channel, provider) (increase(com0_dispatcher_success_total{${labelsFilter}}[1m]))`,
      },
      {
        name: 'failure_count',
        query: `sum by (channel, provider) (increase(com0_dispatcher_failures_total{${labelsFilter}}[1m]))`,
      },
      {
        name: 'breaker',
        query: `max by (channel, provider) (com0_dispatcher_breaker_state{${labelsFilter}})`,
      },
      {
        name: 'last_flip',
        query: `max by (channel, provider) (com0_dispatcher_breaker_last_flip_seconds{${labelsFilter}})`,
      },
    ];

    const results = await Promise.all(
      queries.map((q) =>
        this.promQuery(promBase, q.query)
          .then((r) => ({ name: q.name, rows: r }))
          .catch(() => ({ name: q.name, rows: [] as PromRow[] })),
      ),
    );

    // Build a (channel, provider) keyed merge.
    const merged = new Map<string, Partial<ProviderHealthRow>>();
    for (const block of results) {
      for (const r of block.rows) {
        const k = `${r.channel}.${r.provider}`;
        const existing = merged.get(k) ?? { channel: r.channel, provider: r.provider };
        if (block.name === 'rps') existing.observedRps = r.value;
        if (block.name === 'errors') existing.errorRate1m = r.value;
        if (block.name === 'success_count') existing.successCount1m = Math.round(r.value);
        if (block.name === 'failure_count') existing.failureCount1m = Math.round(r.value);
        if (block.name === 'breaker') existing.breakerState = decodeBreaker(r.value);
        if (block.name === 'last_flip') {
          existing.lastCircuitFlipAt = r.value > 0 ? new Date(r.value * 1000).toISOString() : null;
        }
        merged.set(k, existing);
      }
    }

    return Array.from(merged.values()).map((p): ProviderHealthRow => {
      const cap = PROVIDER_RPS_CAPS[`${p.channel}.${p.provider}`] ?? null;
      const observed = p.observedRps ?? 0;
      return {
        channel: p.channel ?? '',
        provider: p.provider ?? '',
        observedRps: observed,
        capRps: cap,
        saturationPercent: cap ? Math.round((observed / cap) * 100) : null,
        breakerState: p.breakerState ?? 'CLOSED',
        errorRate1m: p.errorRate1m ?? 0,
        successCount1m: p.successCount1m ?? 0,
        failureCount1m: p.failureCount1m ?? 0,
        lastCircuitFlipAt: p.lastCircuitFlipAt ?? null,
      };
    });
  }

  private async promQuery(base: string, query: string): Promise<PromRow[]> {
    const url = new URL('/api/v1/query', base);
    url.searchParams.set('query', query);
    const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) throw new Error(`prom ${res.status}`);
    const json = (await res.json()) as PromResponse;
    if (json.status !== 'success') throw new Error(`prom: ${json.errorType ?? 'unknown'}`);
    return (json.data.result ?? []).map((r) => ({
      channel: r.metric.channel ?? '',
      provider: r.metric.provider ?? '',
      value: Number(r.value[1] ?? 0),
    }));
  }
}

// ---------- Helpers --------------------------------------------------------

interface PromRow {
  channel: string;
  provider: string;
  value: number;
}

interface PromResponse {
  status: 'success' | 'error';
  errorType?: string;
  data: {
    result?: Array<{
      metric: Record<string, string>;
      value: [number, string];
    }>;
  };
}

function decodeBreaker(n: number): ProviderState {
  if (n >= 2) return 'OPEN';
  if (n >= 1) return 'HALF_OPEN';
  return 'CLOSED';
}
