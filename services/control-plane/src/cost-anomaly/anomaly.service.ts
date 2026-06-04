// Cost anomaly detector.
//
// "Why did our SMS bill triple yesterday?" is a question we want
// answered before the customer wakes up to it. We compute hourly spend
// rollups per (project, channel) and compare today's hour to the
// trailing 14-day median for the same hour-of-day. A z-score above
// the configured threshold fires an alert — Slack, webhook, or
// in-app banner.
//
// Why hour-of-day baselines, not daily totals: most B2B traffic is
// bursty around weekday business hours. Comparing 9am-Tuesday-this-
// week to *yesterday's daily total* gives false positives every
// Tuesday morning. The hour-of-day median pattern matches reality
// much better.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface CostAnomaly {
  projectId: string;
  channel: string;
  hour: string;                      // ISO hour bucket
  observedMicros: number;
  baselineMedianMicros: number;
  baselineMadMicros: number;         // median absolute deviation
  zScore: number;                    // how many MADs above the median
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  detail: string;
}

const THRESHOLDS = {
  warn: 4.5,           // ~4.5 MAD ≈ 3σ for normal-ish data
  critical: 8.0,
  // Don't fire for tiny absolute spends — `$0.10 → $0.50` is "5x" but
  // not actionable. Operators should care about real money.
  minAbsoluteMicros: 1_000_000,      // $1
};

@Injectable()
export class CostAnomalyService {
  constructor(private readonly prisma: PrismaService) {}

  // Sweep — runs hourly. Returns the new anomalies surfaced this
  // tick so the caller (Slack bridge / dashboard banner pipeline)
  // can fan them out.
  async sweep(input: { tenantId: string }): Promise<{ anomalies: CostAnomaly[] }> {
    const observedHour = new Date();
    observedHour.setUTCMinutes(0, 0, 0);

    type Row = {
      project_id: string;
      channel: string;
      observed: bigint | string;
      baseline_median: bigint | string;
      baseline_mad: bigint | string;
    };

    // For each (project, channel), join the latest hour bucket against
    // the median + median-absolute-deviation of the same hour-of-day
    // over the trailing 14 days.
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH hourly AS (
         SELECT project_id, channel,
                date_trunc('hour', created_at) AS hour,
                SUM(COALESCE(cost_micros_usd, 0))::bigint AS micros
         FROM messages
         WHERE tenant_id = $1::uuid
           AND created_at >= now() - interval '15 days'
         GROUP BY project_id, channel, hour
       ),
       baseline AS (
         SELECT h.project_id, h.channel,
                EXTRACT(HOUR FROM h.hour) AS hod,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY h.micros) AS median,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY ABS(h.micros - med.hod_median)) AS mad
         FROM hourly h
         JOIN (
           SELECT project_id, channel,
                  EXTRACT(HOUR FROM hour) AS hod,
                  percentile_cont(0.5) WITHIN GROUP (ORDER BY micros) AS hod_median
           FROM hourly
           WHERE hour < $2::timestamptz
           GROUP BY project_id, channel, EXTRACT(HOUR FROM hour)
         ) med ON med.project_id = h.project_id
               AND med.channel   = h.channel
               AND med.hod       = EXTRACT(HOUR FROM h.hour)
         WHERE h.hour < $2::timestamptz
         GROUP BY h.project_id, h.channel, EXTRACT(HOUR FROM h.hour)
       ),
       observed AS (
         SELECT project_id, channel, micros AS observed
         FROM hourly
         WHERE hour = $2::timestamptz
       )
       SELECT o.project_id, o.channel, o.observed,
              COALESCE(b.median, 0)::bigint AS baseline_median,
              COALESCE(b.mad,    0)::bigint AS baseline_mad
       FROM observed o
       LEFT JOIN baseline b
         ON b.project_id = o.project_id
        AND b.channel    = o.channel
        AND b.hod        = EXTRACT(HOUR FROM $2::timestamptz)`,
      input.tenantId,
      observedHour,
    );

    const anomalies: CostAnomaly[] = [];
    for (const r of rows) {
      const observed = Number(r.observed);
      const median = Number(r.baseline_median);
      const mad = Math.max(Number(r.baseline_mad), 1); // avoid /0

      if (observed < THRESHOLDS.minAbsoluteMicros) continue;

      // Modified z-score using MAD scale (robust to outliers).
      const z = (0.6745 * (observed - median)) / mad;
      if (z < THRESHOLDS.warn) continue;

      const severity: CostAnomaly['severity'] = z >= THRESHOLDS.critical ? 'CRITICAL' : 'WARN';
      anomalies.push({
        projectId: r.project_id,
        channel: r.channel,
        hour: observedHour.toISOString(),
        observedMicros: observed,
        baselineMedianMicros: median,
        baselineMadMicros: mad,
        zScore: z,
        severity,
        detail: `${formatUsd(observed)} this hour vs ${formatUsd(median)} median (z=${z.toFixed(1)})`,
      });
    }

    // Persist new anomalies for the dashboard timeline. The unique
    // index on (project, channel, hour) makes the insert idempotent
    // so a re-run during catch-up won't duplicate.
    if (anomalies.length > 0) {
      await this.persist(input.tenantId, anomalies);
    }
    return { anomalies };
  }

  async listRecent(
    tenantId: string,
    projectId: string | null,
    days = 14,
  ): Promise<CostAnomaly[]> {
    type Row = {
      project_id: string;
      channel: string;
      hour: Date;
      observed: bigint;
      median: bigint;
      mad: bigint;
      z_score: number;
      severity: CostAnomaly['severity'];
      detail: string;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT project_id, channel, hour, observed_micros AS observed,
              baseline_median_micros AS median, baseline_mad_micros AS mad,
              z_score, severity, detail
       FROM cost_anomalies
       WHERE tenant_id = $1::uuid
         AND ($2::uuid IS NULL OR project_id = $2::uuid)
         AND hour >= now() - ($3 || ' days')::interval
       ORDER BY hour DESC LIMIT 500`,
      tenantId,
      projectId,
      days,
    );
    return rows.map((r) => ({
      projectId: r.project_id,
      channel: r.channel,
      hour: r.hour.toISOString(),
      observedMicros: Number(r.observed),
      baselineMedianMicros: Number(r.median),
      baselineMadMicros: Number(r.mad),
      zScore: r.z_score,
      severity: r.severity,
      detail: r.detail,
    }));
  }

  // ---------- Internals --------------------------------------------------

  private async persist(tenantId: string, anomalies: CostAnomaly[]): Promise<void> {
    for (const a of anomalies) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO cost_anomalies
          (tenant_id, project_id, channel, hour, observed_micros,
           baseline_median_micros, baseline_mad_micros, z_score, severity, detail)
         VALUES ($1::uuid, $2::uuid, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id, project_id, channel, hour) DO UPDATE
           SET observed_micros = EXCLUDED.observed_micros,
               z_score = EXCLUDED.z_score,
               severity = EXCLUDED.severity,
               detail = EXCLUDED.detail`,
        tenantId,
        a.projectId,
        a.channel,
        a.hour,
        a.observedMicros,
        a.baselineMedianMicros,
        a.baselineMadMicros,
        a.zScore,
        a.severity,
        a.detail,
      );
    }
  }
}

function formatUsd(micros: number): string {
  return (micros / 1_000_000).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}
