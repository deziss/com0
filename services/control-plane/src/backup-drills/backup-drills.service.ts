// Backup verification drills.
//
// Two surfaces:
//
//   • run() — kicked off by the cron worker. Creates a `RUNNING` row,
//     hands it off to the restore pod (provisioned externally), waits
//     for the pod to call back with results, persists the verdict.
//
//   • list() / latest() — operator-facing reads. The dashboard's
//     compliance vault renders the latest result + a 30-day timeline
//     so a SOC 2 auditor can verify the cadence.
//
// We deliberately keep the `restore` step behind a separate worker
// (operator-managed pod template). It needs network access to the
// backup bucket, more memory than the API process, and shouldn't
// share a database connection with production traffic.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type DrillCheckId =
  | 'row_counts_match'
  | 'audit_chain_intact'
  | 'fk_references_valid'
  | 'extensions_loaded'
  | 'pitr_target_reached';

export interface DrillCheckResult {
  id: DrillCheckId;
  passed: boolean;
  detail: string | null;
}

export interface BackupDrill {
  id: string;
  backupLabel: string;
  restoreTargetAt: string;
  status: 'RUNNING' | 'PASSED' | 'FAILED' | 'ABANDONED';
  checks: DrillCheckResult[] | null;
  bytesRestored: number | null;
  durationMs: number | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

@Injectable()
export class BackupDrillsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle (called by the worker pod) ----------------------

  async start(input: { backupLabel: string; restoreTargetAt: string }): Promise<BackupDrill> {
    if (!input.backupLabel || !input.restoreTargetAt) {
      throw new BadRequestException('backupLabel + restoreTargetAt required');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO backup_drills (id, backup_label, restore_target_at)
       VALUES ($1::uuid, $2, $3::timestamptz)`,
      id,
      input.backupLabel,
      input.restoreTargetAt,
    );
    return this.get(id);
  }

  async record(input: {
    id: string;
    checks: DrillCheckResult[];
    bytesRestored: number;
    durationMs: number;
  }): Promise<BackupDrill> {
    const passed = input.checks.every((c) => c.passed);
    await this.prisma.$executeRawUnsafe(
      `UPDATE backup_drills
       SET status = $1, checks_json = $2::jsonb, bytes_restored = $3,
           duration_ms = $4, finished_at = now()
       WHERE id = $5::uuid AND status = 'RUNNING'`,
      passed ? 'PASSED' : 'FAILED',
      JSON.stringify(input.checks),
      input.bytesRestored,
      input.durationMs,
      input.id,
    );
    return this.get(input.id);
  }

  async abandon(id: string, reason: string): Promise<BackupDrill> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE backup_drills
       SET status = 'ABANDONED', error_message = $1, finished_at = now()
       WHERE id = $2::uuid AND status = 'RUNNING'`,
      reason.slice(0, 500),
      id,
    );
    return this.get(id);
  }

  // The worker calls this every ~30s while it's restoring; if a drill
  // hasn't checked in for 60 minutes we mark it ABANDONED so the
  // dashboard doesn't show a stale RUNNING row forever.
  async sweepStuck(): Promise<{ abandoned: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `UPDATE backup_drills
       SET status = 'ABANDONED',
           error_message = 'no heartbeat from restore pod within 60 minutes',
           finished_at = now()
       WHERE status = 'RUNNING' AND started_at < now() - interval '60 minutes'`,
    );
    return { abandoned: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reads -----------------------------------------------------

  async latest(): Promise<BackupDrill | null> {
    const rows = await this.prisma.$queryRawUnsafe<RawDrill[]>(
      `SELECT * FROM backup_drills
       WHERE status IN ('PASSED','FAILED')
       ORDER BY finished_at DESC LIMIT 1`,
    );
    return rows[0] ? toDrill(rows[0]) : null;
  }

  async list(limit = 100): Promise<BackupDrill[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawDrill[]>(
      `SELECT * FROM backup_drills ORDER BY started_at DESC LIMIT $1`,
      Math.min(Math.max(limit, 1), 500),
    );
    return rows.map(toDrill);
  }

  async get(id: string): Promise<BackupDrill> {
    const rows = await this.prisma.$queryRawUnsafe<RawDrill[]>(
      `SELECT * FROM backup_drills WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    if (!rows[0]) throw new NotFoundException('drill not found');
    return toDrill(rows[0]);
  }
}

interface RawDrill {
  id: string;
  backup_label: string;
  restore_target_at: Date;
  status: BackupDrill['status'];
  checks_json: DrillCheckResult[] | null;
  bytes_restored: bigint | number | null;
  duration_ms: number | null;
  error_message: string | null;
  started_at: Date;
  finished_at: Date | null;
}

function toDrill(r: RawDrill): BackupDrill {
  return {
    id: r.id,
    backupLabel: r.backup_label,
    restoreTargetAt: r.restore_target_at.toISOString(),
    status: r.status,
    checks: r.checks_json,
    bytesRestored: r.bytes_restored != null ? Number(r.bytes_restored) : null,
    durationMs: r.duration_ms,
    errorMessage: r.error_message,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
  };
}
