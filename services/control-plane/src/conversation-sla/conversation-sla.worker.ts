import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConversationSlaService } from './conversation-sla.service.js';

// Periodic SLA breach detector. Drives ConversationSlaService.sweepDeadlines()
// on an interval so PENDING deadlines past due_at get flipped to BREACHED
// and warn-window escalations fire close to real-time.
//
// The service handles the actual SQL (idempotent UPDATEs, breach-row
// INSERTs); this worker only schedules. Tight cadence (60s default)
// because SLA dashboards want low staleness; an operator looking at a
// "5-minute first-response" SLA shouldn't see lag of more than ~1 tick.
//
// Multi-replica safe in current form: sweepDeadlines() uses idempotent
// status transitions (PENDING → BREACHED is one-way); duplicate breach
// inserts would race, so future hardening should add FOR UPDATE
// SKIP LOCKED on the overdue SELECT. Acceptable for now since the dev
// stack runs one control-plane replica.
//
// Opt out with COM0_SLA_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60_000;

@Injectable()
export class ConversationSlaWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ConversationSlaWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly sla: ConversationSlaService) {}

  onModuleInit() {
    if (process.env.COM0_SLA_WORKER_DISABLED === 'true') {
      this.log.log('conversation-sla worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`conversation-sla worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    // First sweep ~5s after boot so freshly-due deadlines surface quickly
    // when the control-plane restarts mid-shift.
    setTimeout(() => void this.tick(), 5_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return; // not re-entrant
    this.running = true;
    try {
      const result = await this.sla.sweepDeadlines();
      if (result.breached > 0 || result.escalated > 0) {
        this.log.log(
          `sla tick: checked=${result.checked} breached=${result.breached} escalated=${result.escalated}`,
        );
      }
    } catch (err) {
      this.log.warn(`sla tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_SLA_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
