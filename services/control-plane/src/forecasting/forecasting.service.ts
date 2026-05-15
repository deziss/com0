// Tenant usage forecasting.
//
// Operators want a "you'll spend ~$X by month-end at the current
// rate" answer on the billing page. Three forecasts ship:
//
//   • Linear     — extrapolate this month's daily average to the
//                  remaining days. Cheap, transparent, the right
//                  default for steady B2B traffic.
//
//   • Day-of-week — bucket the trailing 30 days by weekday and project
//                  the remaining month using each weekday's median.
//                  Catches the "we send 5x more on Tuesdays" pattern.
//
//   • Trailing-7 — exponential weight (more recent days count more).
//                  Catches an actual ramp; lags a sudden cliff.
//
// We surface all three so operators can pick the framing that matches
// their reality. The dashboard shows the median and the spread; if
// the spread is wide it's flagged as low-confidence.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface ForecastResult {
  // Period being forecast.
  monthStart: string;
  monthEnd: string;
  daysElapsed: number;
  daysRemaining: number;
  // Spend so far this month, in micro-USD.
  spentMicrosUsd: number;
  // Three forecasts, all in micro-USD.
  linearProjectionMicros: number;
  dayOfWeekProjectionMicros: number;
  trailingSevenProjectionMicros: number;
  // Aggregate of the three for the headline number.
  medianProjectionMicros: number;
  // Wider gap → less confidence.
  spreadMicros: number;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  perChannel: {
    channel: string;
    spentMicros: number;
    projectedMicros: number;
  }[];
}

@Injectable()
export class ForecastingService {
  constructor(private readonly prisma: PrismaService) {}

  async forecast(input: { tenantId: string; projectId?: string | null }): Promise<ForecastResult> {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59));
    const totalDaysInMonth = monthEnd.getUTCDate();
    const daysElapsed = Math.max(1, now.getUTCDate());
    const daysRemaining = totalDaysInMonth - daysElapsed;

    // 30-day trailing window for the day-of-week + trailing-7 models.
    const trailingStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 30));

    type Row = { day: Date; channel: string; total: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT date_trunc('day', "createdAt")::date AS day,
              channel,
              COALESCE(SUM("costMicrosUsd"), 0)::bigint AS total
       FROM messages
       WHERE "tenantId" = $1::uuid
         AND ($2::uuid IS NULL OR "projectId" = $2::uuid)
         AND "createdAt" >= $3::timestamptz
         AND direction = 'OUTBOUND'
       GROUP BY day, channel
       ORDER BY day ASC`,
      input.tenantId,
      input.projectId ?? null,
      trailingStart,
    );

    // ---------- Aggregate by day -----------------------------------------

    const dailyTotals = new Map<string, number>();
    const dailyByChannel = new Map<string, Map<string, number>>();
    for (const r of rows) {
      const dayKey = r.day.toISOString().slice(0, 10);
      dailyTotals.set(dayKey, (dailyTotals.get(dayKey) ?? 0) + Number(r.total));
      let chMap = dailyByChannel.get(dayKey);
      if (!chMap) {
        chMap = new Map();
        dailyByChannel.set(dayKey, chMap);
      }
      chMap.set(r.channel, (chMap.get(r.channel) ?? 0) + Number(r.total));
    }

    // ---------- Spent this month ----------------------------------------

    let spentThisMonth = 0;
    const channelSpentThisMonth = new Map<string, number>();
    for (const [day, total] of dailyTotals) {
      if (new Date(day) >= monthStart) {
        spentThisMonth += total;
        const chMap = dailyByChannel.get(day);
        if (chMap) {
          for (const [ch, n] of chMap) {
            channelSpentThisMonth.set(ch, (channelSpentThisMonth.get(ch) ?? 0) + n);
          }
        }
      }
    }

    // ---------- Linear forecast ------------------------------------------

    const linearDailyAvg = spentThisMonth / daysElapsed;
    const linearProjection = spentThisMonth + linearDailyAvg * daysRemaining;

    // ---------- Day-of-week forecast -------------------------------------
    //
    // Use the *median* per weekday across the trailing 30 days. Median
    // ignores the one-off campaign spike better than a mean.

    const byWeekday = new Map<number, number[]>();
    for (const [day, total] of dailyTotals) {
      const dow = new Date(day + 'T00:00:00Z').getUTCDay();
      const arr = byWeekday.get(dow) ?? [];
      arr.push(total);
      byWeekday.set(dow, arr);
    }
    const weekdayMedians = new Map<number, number>();
    for (const [dow, arr] of byWeekday) {
      weekdayMedians.set(dow, median(arr));
    }
    let dowProjection = spentThisMonth;
    for (let d = daysElapsed + 1; d <= totalDaysInMonth; d++) {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), d));
      const dow = date.getUTCDay();
      dowProjection += weekdayMedians.get(dow) ?? linearDailyAvg;
    }

    // ---------- Trailing-7 exponential weight ---------------------------

    const trailing7: number[] = [];
    for (let offset = 0; offset < 7; offset++) {
      const day = new Date(now.getTime());
      day.setUTCDate(day.getUTCDate() - offset - 1);
      const key = day.toISOString().slice(0, 10);
      trailing7.push(dailyTotals.get(key) ?? 0);
    }
    // Weights — most recent day counts ~3.5x more than 6 days ago.
    const weights = [0.30, 0.22, 0.16, 0.12, 0.09, 0.07, 0.04];
    let weightedDaily = 0;
    let totalWeight = 0;
    trailing7.forEach((v, i) => {
      weightedDaily += v * weights[i];
      totalWeight += weights[i];
    });
    const t7Daily = totalWeight > 0 ? weightedDaily / totalWeight : linearDailyAvg;
    const t7Projection = spentThisMonth + t7Daily * daysRemaining;

    // ---------- Aggregate -----------------------------------------------

    const projections = [linearProjection, dowProjection, t7Projection].sort((a, b) => a - b);
    const medianProjection = projections[1];
    const spread = projections[2] - projections[0];
    const confidence: 'HIGH' | 'MEDIUM' | 'LOW' =
      spread < medianProjection * 0.15 ? 'HIGH' : spread < medianProjection * 0.4 ? 'MEDIUM' : 'LOW';

    // Per-channel: scale each channel's monthly-so-far by the linear
    // ratio. Cheaper than running the three models per channel; close
    // enough for the dashboard tile.
    const perChannel: ForecastResult['perChannel'] = [];
    const linearRatio = linearProjection / Math.max(1, spentThisMonth);
    for (const [channel, spent] of channelSpentThisMonth) {
      perChannel.push({
        channel,
        spentMicros: spent,
        projectedMicros: Math.round(spent * linearRatio),
      });
    }
    perChannel.sort((a, b) => b.projectedMicros - a.projectedMicros);

    return {
      monthStart: monthStart.toISOString(),
      monthEnd: monthEnd.toISOString(),
      daysElapsed,
      daysRemaining,
      spentMicrosUsd: spentThisMonth,
      linearProjectionMicros: Math.round(linearProjection),
      dayOfWeekProjectionMicros: Math.round(dowProjection),
      trailingSevenProjectionMicros: Math.round(t7Projection),
      medianProjectionMicros: Math.round(medianProjection),
      spreadMicros: Math.round(spread),
      confidence,
      perChannel,
    };
  }
}

// ---------- Helpers --------------------------------------------------------

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
