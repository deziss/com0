import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { TrialConversionService } from './trial-conversion.service.js';

// Hourly sweeper for expired trials.
//
// TrialConversionService.sweepExpired() flips ACTIVE trial_episodes
// whose expires_at has passed to EXPIRED state, stamping ended_at.
// Service docstring at the top of trial-conversion.service.ts states:
// "On expiry, the scheduler flips ACTIVE → EXPIRED." — that scheduler
// is this worker.
//
// Cadence: 60 min default. Trials are day-grained so an hour of slack
// has no visible impact; faster ticks would just observe no work.
//
// Opt out with COM0_TRIAL_CONVERSION_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60 * 60_000;

@Injectable()
export class TrialConversionWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(TrialConversionWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly trials: TrialConversionService) {}

  onModuleInit() {
    if (process.env.COM0_TRIAL_CONVERSION_WORKER_DISABLED === 'true') {
      this.log.log('trial-conversion worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`trial-conversion worker starting (interval=${intervalMs}ms)`);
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
      const { expired } = await this.trials.sweepExpired();
      if (expired > 0) {
        this.log.log(`trial-conversion tick: expired=${expired}`);
      }
    } catch (err) {
      this.log.warn(`trial-conversion tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_TRIAL_CONVERSION_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 60_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
