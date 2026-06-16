import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { ComplianceService } from '../compliance/compliance.service.js';

// Daily compliance-posture snapshotter (SOC 2 trend evidence).
//
// For each live tenant, recompute the compliance posture (audit-chain
// integrity, SSO/MFA, PII redaction, residency, encryption) and persist a
// dated score + full signal set. Auditors get a defensible time series of
// "posture on date X" rather than only the live value.
//
// Opt out with COM0_COMPLIANCE_POSTURE_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily
const MAX_TENANTS_PER_TICK = 1000;

@Injectable()
export class CompliancePostureWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(CompliancePostureWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly compliance: ComplianceService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_COMPLIANCE_POSTURE_WORKER_DISABLED === 'true') {
      this.log.log('compliance-posture worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`compliance-posture worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 25_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      type Row = { id: string };
      const tenants = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT id FROM tenants WHERE deleted_at IS NULL LIMIT ${MAX_TENANTS_PER_TICK + 1}`,
      );
      const capped = tenants.length > MAX_TENANTS_PER_TICK;
      const work = capped ? tenants.slice(0, MAX_TENANTS_PER_TICK) : tenants;

      let written = 0;
      for (const { id } of work) {
        try {
          const posture = await this.compliance.getPosture(id);
          const total = posture.signals.length;
          const ok = posture.signals.filter((s) => s.status === 'OK').length;
          const score = total === 0 ? 0 : Math.round((ok / total) * 100);
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO compliance_posture_snapshots (tenant_id, score, signals_json)
             VALUES ($1::uuid, $2, $3::jsonb)`,
            id,
            score,
            JSON.stringify(posture.signals),
          );
          written++;
        } catch (err) {
          this.log.warn(`posture snapshot failed for tenant ${id}: ${(err as Error).message}`);
        }
      }
      this.log.log(
        `compliance-posture tick: tenants=${work.length} written=${written}${
          capped ? ` (capped at ${MAX_TENANTS_PER_TICK})` : ''
        }`,
      );
    } catch (err) {
      this.log.warn(`compliance-posture tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_COMPLIANCE_POSTURE_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 60_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
