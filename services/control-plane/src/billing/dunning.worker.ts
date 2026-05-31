import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DunningService } from './dunning.service.js';

// Periodic dunning sweep. DunningService.due() returns rows whose
// next_attempt_at has come; this worker drives the poll on an interval
// and surfaces counts to logs.
//
// In production the loop would call the Stripe / Razorpay retry API,
// then DunningService.advance(id, retrySucceeded). That payment-side
// call lives one layer down and is not coded here yet. Default
// behavior is OBSERVE-ONLY: log the due count, don't auto-advance —
// so a control-plane restart doesn't burn through a customer's dunning
// schedule without a real retry attempt behind it.
//
// Set COM0_DUNNING_AUTO_ADVANCE=true to advance stages locally
// (assumes retry failed). Useful for dev/E2E to see the state machine
// progress without standing up Stripe test mode.
//
// Cadence: 10 minutes default. Schedule has day-level granularity so
// tight polling buys nothing.
//
// Opt out with COM0_DUNNING_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 10 * 60_000;

@Injectable()
export class DunningWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(DunningWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly dunning: DunningService) {}

  onModuleInit() {
    if (process.env.COM0_DUNNING_WORKER_DISABLED === 'true') {
      this.log.log('dunning worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    const mode =
      process.env.COM0_DUNNING_AUTO_ADVANCE === 'true' ? 'auto-advance' : 'observe-only';
    this.log.log(`dunning worker starting (interval=${intervalMs}ms mode=${mode})`);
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
      const due = await this.dunning.due(100);
      if (due.length === 0) {
        this.running = false;
        return;
      }
      this.log.log(`dunning tick: ${due.length} rows due`);
      if (process.env.COM0_DUNNING_AUTO_ADVANCE === 'true') {
        for (const row of due) {
          // No real retry call here — pass retrySucceeded=false so the
          // state machine walks pending → email_1 → email_2 → final →
          // suspended over its configured day-schedule. Real payment-
          // side retry lives in the Stripe/Razorpay adapter (not yet
          // wired into this worker).
          await this.dunning.advance(row.id, false).catch((err) => {
            this.log.warn(`advance ${row.id} failed: ${(err as Error).message}`);
          });
        }
      }
    } catch (err) {
      this.log.warn(`dunning tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_DUNNING_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
