import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { CostAnomalyService } from './anomaly.service.js';

// Hourly cost-anomaly sweeper.
//
// CostAnomalyService.sweep({tenantId}) compares current-hour spend to a
// rolling baseline median per (project, channel) and writes anomalies to
// the cost_anomalies table. This worker iterates ACTIVE tenants and ticks
// each one. Per-tenant errors are caught so one bad tenant doesn't stall
// the whole sweep.
//
// Cadence: 60 min default — service comment says "runs hourly". Faster
// ticks would just observe the same hour bucket.
//
// Opt out with COM0_COST_ANOMALY_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60 * 60_000;

@Injectable()
export class CostAnomalyWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CostAnomalyWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly anomaly: CostAnomalyService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_COST_ANOMALY_WORKER_DISABLED === 'true') {
      this.log.log('cost-anomaly worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`cost-anomaly worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 30_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const tenants = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM tenants WHERE status = 'ACTIVE' AND deleted_at IS NULL`,
      );
      let totalAnomalies = 0;
      for (const t of tenants) {
        try {
          const { anomalies } = await this.anomaly.sweep({ tenantId: t.id });
          totalAnomalies += anomalies.length;
        } catch (err) {
          this.log.warn(`sweep tenant ${t.id} failed: ${(err as Error).message}`);
        }
      }
      if (totalAnomalies > 0) {
        this.log.log(`cost-anomaly tick: tenants=${tenants.length} anomalies=${totalAnomalies}`);
      }
    } catch (err) {
      this.log.warn(`cost-anomaly tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_COST_ANOMALY_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 60_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
