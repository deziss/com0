import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BackupDrillsService } from './backup-drills.service.js';

// Janitor for backup-drill restore runs.
//
// A drill goes RUNNING when an operator (or scheduled job) kicks off a
// restore-pod; that pod heartbeats and finally calls record() with the
// PASSED/FAILED verdict. If the pod dies mid-restore the drill is stuck in
// RUNNING forever and skews the SOC2 "last successful restore" evidence.
// BackupDrillsService.sweepStuck() flips RUNNING drills with no heartbeat
// for 60 min to ABANDONED. This worker drives that sweep.
//
// Cadence: 15 min default — the stuck threshold is 60 min, so a quarter-
// hour sweep abandons a dead drill within ~75 min worst case.
//
// Opt out with COM0_BACKUP_DRILLS_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 15 * 60_000;

@Injectable()
export class BackupDrillsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(BackupDrillsWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly drills: BackupDrillsService) {}

  onModuleInit() {
    if (process.env.COM0_BACKUP_DRILLS_WORKER_DISABLED === 'true') {
      this.log.log('backup-drills worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`backup-drills worker starting (interval=${intervalMs}ms)`);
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
      const { abandoned } = await this.drills.sweepStuck();
      if (abandoned > 0) this.log.warn(`backup-drills tick: abandoned=${abandoned} stuck drills`);
    } catch (err) {
      this.log.warn(`backup-drills tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_BACKUP_DRILLS_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 60_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
