import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { SiemService } from './siem.service.js';

// Periodic worker that drives SiemService.forwardOnce() in-process.
//
// The service already handles cursor advancement, batch shipping, backoff,
// and auto-disable on long failure streaks. All this worker does is fire
// the tick on an interval and surface counters to logs / OTel.
//
// In production deployments where the control-plane is replicated, every
// replica ticks; forwardOnce() uses FOR UPDATE SKIP LOCKED on the
// forwarder rows so contention is safe — only one replica picks up any
// given forwarder per tick.
//
// Opt out with COM0_SIEM_WORKER_DISABLED=true (useful in tests + during
// migrations).

const DEFAULT_INTERVAL_MS = 30 * 60_000; // 30 min, matches the comment in siem.service.ts

@Injectable()
export class SiemForwarderWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SiemForwarderWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly siem: SiemService) {}

  onModuleInit() {
    if (process.env.COM0_SIEM_WORKER_DISABLED === 'true') {
      this.log.log('siem forwarder worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`siem forwarder worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    // Run once shortly after boot so the first tick doesn't wait a full
    // interval — useful for self-host where a tenant just configured a
    // forwarder and wants to see events flow within a minute.
    setTimeout(() => void this.tick(), 5_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return; // overlap-protect: ticks are not re-entrant
    this.running = true;
    try {
      const result = await this.siem.forwardOnce();
      if (result.eventsShipped > 0) {
        this.log.log(
          `siem tick: forwarders=${result.forwardersProcessed} events=${result.eventsShipped}`,
        );
      }
    } catch (err) {
      this.log.warn(`siem tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_SIEM_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
