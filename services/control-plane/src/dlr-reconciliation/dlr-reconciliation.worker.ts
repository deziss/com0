import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DlrReconciliationService } from './dlr-reconciliation.service.js';

// Periodic delivery-receipt reconciliation. Drives the service's tick()
// which polls upstream providers for messages that never got a DLR back
// via the inbound webhook path. Without this driver, messages stuck in
// SENT (no DELIVERED / FAILED yet) would languish in the table forever
// for any provider that's flaky on webhook delivery.
//
// Cadence: 2 minutes default. Tick() does its own internal backoff
// (1m → 5m → 15m → 1h → 6h) per-expectation, so ticking faster only
// helps freshly-due rows. Tight enough that operators see status
// changes within a couple minutes; loose enough that we're not
// hammering Twilio's lookup API for tenants with quiet traffic.
//
// Multi-replica safe: tick() uses FOR UPDATE SKIP LOCKED on the
// expectations queue.
//
// Opt out with COM0_DLR_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 120_000;

@Injectable()
export class DlrReconciliationWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(DlrReconciliationWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly dlr: DlrReconciliationService) {}

  onModuleInit() {
    if (process.env.COM0_DLR_WORKER_DISABLED === 'true') {
      this.log.log('dlr-reconciliation worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`dlr-reconciliation worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 10_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.dlr.tick();
      if (result.polled > 0 || result.gaveUp > 0) {
        this.log.log(
          `dlr tick: checked=${result.checked} polled=${result.polled} gaveUp=${result.gaveUp}`,
        );
      }
    } catch (err) {
      this.log.warn(`dlr tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_DLR_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
