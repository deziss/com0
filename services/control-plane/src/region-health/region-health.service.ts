// Multi-region service health rollup.
//
// Each region (us-east-1 / eu-west-1 / ap-south-1 / etc.) runs a copy of
// every service. They heartbeat in here every ~30 seconds; we maintain a
// "latest per (region, service)" table for instant rollup queries plus a
// rolling 7-day window for trending.
//
// The rollup powers three things:
//
//   1. The public status page (`status.com0.dev`) — shows aggregate
//      region status with a 5-minute cache.
//   2. The internal "should we fail over" dashboard — operators
//      consult this during incident response.
//   3. The tenant-facing "your home region" widget on the dashboard's
//      compliance page — proves data residency hasn't drifted.
//
// Service rollup logic: if any service in a region is DOWN -> region is
// DOWN. If any is DEGRADED -> region is DEGRADED. Otherwise OK. That's
// intentionally pessimistic; we'd rather over-alert than have a customer
// notice a problem before we do.
//
// Stale heartbeats (no report in >2 minutes) auto-flip to DEGRADED so a
// silently-dead reporter doesn't keep showing OK forever.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type RegionStatus = 'OK' | 'DEGRADED' | 'DOWN';

export interface ServiceHealth {
  service: string;
  status: RegionStatus;
  latencyP95Ms: number | null;
  errorRateBps: number | null;
  inflightCount: number | null;
  lastReportedAt: string;
  incidentStartedAt: string | null;
  metadata: Record<string, unknown>;
}

export interface RegionHealth {
  region: string;
  status: RegionStatus;
  services: ServiceHealth[];
  worstSince: string | null;
  computedAt: string;
}

const STALE_AFTER_MS = 2 * 60 * 1000;

@Injectable()
export class RegionHealthService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Reporter intake ---------------------------------------------

  // Called by every region's services on a 30-second tick. Idempotent: we
  // upsert the latest-status row + always append a heartbeat for trending.
  async heartbeat(input: {
    region: string;
    service: string;
    status: RegionStatus;
    latencyP95Ms?: number;
    errorRateBps?: number;
    inflightCount?: number;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO region_heartbeats
        (region, service, status, latency_p95_ms, error_rate_bps,
         inflight_count, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      input.region,
      input.service,
      input.status,
      input.latencyP95Ms ?? null,
      input.errorRateBps ?? null,
      input.inflightCount ?? null,
      JSON.stringify(input.metadata ?? {}),
    );

    // Upsert the latest-status row. We branch incident_started_at:
    //  - on transition OK -> non-OK: stamp now()
    //  - on transition non-OK -> OK: clear it
    //  - else: preserve the existing value
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO region_service_status
        (region, service, status, latency_p95_ms, error_rate_bps,
         inflight_count, metadata_json, incident_started_at, last_reported_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb,
               CASE WHEN $3 = 'OK' THEN NULL ELSE now() END,
               now())
       ON CONFLICT (region, service) DO UPDATE SET
         status = EXCLUDED.status,
         latency_p95_ms = EXCLUDED.latency_p95_ms,
         error_rate_bps = EXCLUDED.error_rate_bps,
         inflight_count = EXCLUDED.inflight_count,
         metadata_json = EXCLUDED.metadata_json,
         incident_started_at = CASE
           WHEN EXCLUDED.status = 'OK' THEN NULL
           WHEN region_service_status.status = 'OK' THEN now()
           ELSE region_service_status.incident_started_at
         END,
         last_reported_at = now()`,
      input.region,
      input.service,
      input.status,
      input.latencyP95Ms ?? null,
      input.errorRateBps ?? null,
      input.inflightCount ?? null,
      JSON.stringify(input.metadata ?? {}),
    );
  }

  // ---------- Rollup queries ----------------------------------------------

  async listRegions(): Promise<RegionHealth[]> {
    type Row = {
      region: string;
      service: string;
      status: RegionStatus;
      latency_p95_ms: number | null;
      error_rate_bps: number | null;
      inflight_count: number | null;
      metadata_json: Record<string, unknown> | null;
      incident_started_at: Date | null;
      last_reported_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT region, service, status, latency_p95_ms, error_rate_bps,
              inflight_count, metadata_json, incident_started_at, last_reported_at
       FROM region_service_status
       ORDER BY region, service`,
    );

    const byRegion = new Map<string, ServiceHealth[]>();
    const now = Date.now();
    for (const row of rows) {
      const stale = now - row.last_reported_at.getTime() > STALE_AFTER_MS;
      const status: RegionStatus = stale && row.status === 'OK' ? 'DEGRADED' : row.status;
      const list = byRegion.get(row.region) ?? [];
      list.push({
        service: row.service,
        status,
        latencyP95Ms: row.latency_p95_ms,
        errorRateBps: row.error_rate_bps,
        inflightCount: row.inflight_count,
        metadata: { ...(row.metadata_json ?? {}), stale },
        lastReportedAt: row.last_reported_at.toISOString(),
        incidentStartedAt: row.incident_started_at?.toISOString() ?? null,
      });
      byRegion.set(row.region, list);
    }

    const computedAt = new Date().toISOString();
    const result: RegionHealth[] = [];
    for (const [region, services] of byRegion) {
      result.push({
        region,
        status: rollupStatus(services),
        services,
        worstSince: pickWorstSince(services),
        computedAt,
      });
    }
    return result.sort((a, b) => a.region.localeCompare(b.region));
  }

  async getRegion(region: string): Promise<RegionHealth | null> {
    const all = await this.listRegions();
    return all.find((r) => r.region === region) ?? null;
  }

  async overallStatus(): Promise<{ status: RegionStatus; degradedRegions: string[]; downRegions: string[] }> {
    const regions = await this.listRegions();
    const degradedRegions = regions.filter((r) => r.status === 'DEGRADED').map((r) => r.region);
    const downRegions = regions.filter((r) => r.status === 'DOWN').map((r) => r.region);
    const status: RegionStatus = downRegions.length > 0 ? 'DOWN' : degradedRegions.length > 0 ? 'DEGRADED' : 'OK';
    return { status, degradedRegions, downRegions };
  }

  // Drop heartbeats older than 7 days. Wired to the scheduler.
  async sweepStaleHeartbeats(): Promise<{ deletedRows: number }> {
    const deleted = await this.prisma.$executeRawUnsafe(
      `DELETE FROM region_heartbeats
       WHERE reported_at < now() - INTERVAL '7 days'`,
    );
    return { deletedRows: deleted };
  }
}

function rollupStatus(services: ServiceHealth[]): RegionStatus {
  if (services.some((s) => s.status === 'DOWN')) return 'DOWN';
  if (services.some((s) => s.status === 'DEGRADED')) return 'DEGRADED';
  return 'OK';
}

function pickWorstSince(services: ServiceHealth[]): string | null {
  let worst: string | null = null;
  for (const s of services) {
    if (!s.incidentStartedAt) continue;
    if (!worst || s.incidentStartedAt < worst) worst = s.incidentStartedAt;
  }
  return worst;
}
