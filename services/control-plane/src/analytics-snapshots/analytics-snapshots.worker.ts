import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { AnalyticsService } from '../analytics/analytics.service.js';

// Hourly analytics snapshotter.
//
// For each tenant/project that sent traffic in the trailing window, compute
// deliverability + volume + cost for the current UTC hour and UPSERT a row
// into analytics_snapshots. Raw message_events age out under retention; these
// rolled-up snapshots keep the dashboard's trend charts cheap and durable.
//
// Multi-replica safe: the UPSERT is idempotent on (tenant,project,bucket,
// granularity), so two replicas writing the same hour just overwrite with the
// same numbers.
//
// Opt out with COM0_ANALYTICS_SNAPSHOTS_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // hourly
const MAX_PAIRS_PER_TICK = 500;

@Injectable()
export class AnalyticsSnapshotsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AnalyticsSnapshotsWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly analytics: AnalyticsService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_ANALYTICS_SNAPSHOTS_WORKER_DISABLED === 'true') {
      this.log.log('analytics-snapshots worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`analytics-snapshots worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 20_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      type Pair = { tenant_id: string; project_id: string };
      const pairs = await this.prisma.$queryRawUnsafe<Pair[]>(
        `SELECT DISTINCT tenant_id, project_id
         FROM messages
         WHERE created_at > now() - interval '2 hours'
         LIMIT ${MAX_PAIRS_PER_TICK + 1}`,
      );
      const capped = pairs.length > MAX_PAIRS_PER_TICK;
      const work = capped ? pairs.slice(0, MAX_PAIRS_PER_TICK) : pairs;

      const now = new Date();
      const bucket = new Date(now);
      bucket.setUTCMinutes(0, 0, 0); // start of current UTC hour

      let written = 0;
      for (const { tenant_id, project_id } of work) {
        try {
          const [deliverability, volume, usage] = await Promise.all([
            this.analytics.deliverabilityRate(tenant_id, project_id, { from: bucket, to: now }),
            this.analytics.channelVolume(tenant_id, project_id, {
              from: bucket,
              to: now,
              granularity: 'hour',
            }),
            this.analytics.usageSummary(tenant_id, { from: bucket, to: now }),
          ]);
          const metrics = {
            deliverability,
            volume,
            cost: usage.filter((u) => u.project_id === project_id),
          };
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO analytics_snapshots
               (tenant_id, project_id, bucket, granularity, metrics_json)
             VALUES ($1::uuid, $2::uuid, $3::timestamptz, 'hour', $4::jsonb)
             ON CONFLICT (tenant_id, project_id, bucket, granularity)
             DO UPDATE SET metrics_json = EXCLUDED.metrics_json, created_at = now()`,
            tenant_id,
            project_id,
            bucket.toISOString(),
            jsonStringify(metrics),
          );
          written++;
        } catch (err) {
          this.log.warn(
            `snapshot failed for ${tenant_id}/${project_id}: ${(err as Error).message}`,
          );
        }
      }
      this.log.log(
        `analytics-snapshots tick: pairs=${work.length} written=${written}${
          capped ? ` (capped at ${MAX_PAIRS_PER_TICK})` : ''
        }`,
      );
    } catch (err) {
      this.log.warn(`analytics-snapshots tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_ANALYTICS_SNAPSHOTS_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 60_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}

// Analytics queries return bigint counts which JSON.stringify cannot serialize.
// Coerce bigint → number (counts are well under 2^53) before persisting.
function jsonStringify(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
}
