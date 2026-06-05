import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ScheduledImportsService } from './scheduled-imports.service.js';

// Cron driver for scheduled contact imports.
//
// ScheduledImportsService.tick() claims the single most-overdue enabled
// schedule (FOR UPDATE SKIP LOCKED), opens a RUNNING run row, and rolls
// next_run_at to the cron's next firing. It does NOT fetch the file — the
// production import-execution worker downloads + parses and calls
// completeRun/failRun. This worker's job is purely to fire the schedule on
// time and drain every schedule that's due this minute.
//
// We loop tick() until it returns ranScheduleId === null (no more due) or
// we hit MAX_PER_TICK, so a backlog drains across one wake rather than one
// schedule per minute.
//
// Multi-replica safe (SKIP LOCKED on claim).
//
// Opt out with COM0_SCHEDULED_IMPORTS_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60_000;
const MAX_PER_TICK = 50;

@Injectable()
export class ScheduledImportsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ScheduledImportsWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly imports: ScheduledImportsService) {}

  onModuleInit() {
    if (process.env.COM0_SCHEDULED_IMPORTS_WORKER_DISABLED === 'true') {
      this.log.log('scheduled-imports worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`scheduled-imports worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 15_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      let fired = 0;
      for (let i = 0; i < MAX_PER_TICK; i++) {
        const { ranScheduleId } = await this.imports.tick();
        if (!ranScheduleId) break;
        fired++;
      }
      if (fired > 0) this.log.log(`scheduled-imports tick: fired=${fired}`);
    } catch (err) {
      this.log.warn(`scheduled-imports tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_SCHEDULED_IMPORTS_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 10_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
