// Scheduled (recurring) imports.
//
// `contact-imports` handles ad-hoc uploads; this is the cron-driven
// "pull the same file from S3 every morning" surface. Sources are S3,
// SFTP, or HTTPS GET. Credentials are referenced by `secrets` ids — we
// never persist plaintext keys here.
//
// Idempotency: we hash the downloaded file and skip the run if the
// hash matches the last successful ingest. That covers the common case
// where the upstream re-publishes the same file on a flaky cron.
//
// The actual import path reuses the contact-imports pipeline (column
// mapping via csv-mapper, dedupe via contact-dedup, tagging via
// contact-tags) — this module only owns the schedule + the run history.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SourceKind = 'S3' | 'SFTP' | 'HTTPS_GET';
export type FileFormat = 'CSV' | 'JSONL' | 'TSV';
export type RunState =
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED_NO_CHANGE';

export interface ScheduledImport {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  sourceKind: SourceKind;
  sourceConfig: Record<string, unknown>;
  fileFormat: FileFormat;
  csvMappingId: string | null;
  cronExpr: string;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ImportRun {
  id: string;
  scheduledImportId: string;
  state: RunState;
  fileSha256: string | null;
  rowsTotal: number | null;
  rowsInserted: number | null;
  rowsUpdated: number | null;
  rowsSkipped: number | null;
  rowsErrored: number | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

@Injectable()
export class ScheduledImportsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    name: string;
    sourceKind: SourceKind;
    sourceConfig: Record<string, unknown>;
    fileFormat: FileFormat;
    csvMappingId?: string;
    cronExpr: string;
    timezone?: string;
    createdBy: string;
  }): Promise<ScheduledImport> {
    validateCron(input.cronExpr);
    validateSourceConfig(input.sourceKind, input.sourceConfig);
    const id = crypto.randomUUID();
    const nextRun = nextFiringAfter(new Date(), input.cronExpr);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_imports
         (id, tenant_id, project_id, name, source_kind, source_config,
          file_format, csv_mapping_id, cron_expr, timezone, next_run_at,
          created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb,
               $7, $8::uuid, $9, COALESCE($10, 'UTC'), $11, $12::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.sourceKind,
      JSON.stringify(input.sourceConfig),
      input.fileFormat,
      input.csvMappingId ?? null,
      input.cronExpr,
      input.timezone,
      nextRun,
      input.createdBy,
    );
    return (await this.get({ tenantId: input.tenantId, id }))!;
  }

  async list(input: { tenantId: string; projectId: string }): Promise<ScheduledImport[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawImport[]>(
      `SELECT * FROM scheduled_imports
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      input.tenantId,
      input.projectId,
    );
    return rows.map(toImport);
  }

  async get(input: { tenantId: string; id: string }): Promise<ScheduledImport | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawImport[]>(
      `SELECT * FROM scheduled_imports WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toImport(row) : null;
  }

  async setEnabled(input: {
    tenantId: string;
    id: string;
    enabled: boolean;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_imports
       SET enabled = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.enabled,
    );
    if (result === 0) throw new NotFoundException('schedule not found');
  }

  async delete(input: { tenantId: string; id: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `DELETE FROM scheduled_imports WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    if (result === 0) throw new NotFoundException('schedule not found');
  }

  // ---------- Run management ---------------------------------------------

  async runs(scheduledImportId: string): Promise<ImportRun[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRun[]>(
      `SELECT * FROM scheduled_import_runs
       WHERE scheduled_import_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT 50`,
      scheduledImportId,
    );
    return rows.map(toRun);
  }

  // Manually fire — useful for "I just fixed the CSV format, re-pull
  // now without waiting for the next cron tick".
  async runNow(input: { tenantId: string; id: string }): Promise<{ runId: string }> {
    const imp = await this.get({ tenantId: input.tenantId, id: input.id });
    if (!imp) throw new NotFoundException('schedule not found');
    const runId = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_import_runs (id, scheduled_import_id) VALUES ($1::uuid, $2::uuid)`,
      runId,
      input.id,
    );
    return { runId };
  }

  // ---------- Worker tick -------------------------------------------------

  // The scheduler ticks this every ~60 seconds. Picks the next due
  // schedule and either kicks off a run or notes that the content
  // hasn't changed since last time.
  async tick(now: Date = new Date()): Promise<{ ranScheduleId: string | null; verdict: RunState | null }> {
    type DueRow = {
      id: string;
      cron_expr: string;
      last_file_sha256: string | null;
    };
    const due = await this.prisma.$queryRawUnsafe<DueRow[]>(
      `UPDATE scheduled_imports
       SET last_run_at = now(),
           next_run_at = NULL
       WHERE id = (
         SELECT id FROM scheduled_imports
         WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= $1
         ORDER BY next_run_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, cron_expr, last_file_sha256`,
      now,
    );
    if (due.length === 0) return { ranScheduleId: null, verdict: null };
    const row = due[0];

    const runId = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_import_runs (id, scheduled_import_id, state, started_at)
       VALUES ($1::uuid, $2::uuid, 'RUNNING', now())`,
      runId,
      row.id,
    );

    // We don't fetch the file here — the production import worker does.
    // We persist the QUEUED→RUNNING transition + roll the cron's next
    // firing time so the schedule stays accurate.
    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_imports SET next_run_at = $2 WHERE id = $1::uuid`,
      row.id,
      nextFiringAfter(now, row.cron_expr),
    );

    return { ranScheduleId: row.id, verdict: 'RUNNING' };
  }

  // Called by the import-execution worker after it downloads + parses
  // the file. We mark the run COMPLETED, store counters, and dedup-skip
  // if the file content hasn't changed.
  async completeRun(input: {
    runId: string;
    fileSha256: string;
    rowsTotal: number;
    rowsInserted: number;
    rowsUpdated: number;
    rowsSkipped: number;
    rowsErrored: number;
  }): Promise<void> {
    type Row = { scheduled_import_id: string };
    const [parent] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT scheduled_import_id FROM scheduled_import_runs WHERE id = $1::uuid`,
      input.runId,
    );
    if (!parent) throw new NotFoundException('run not found');

    type Sch = { last_file_sha256: string | null };
    const [sch] = await this.prisma.$queryRawUnsafe<Sch[]>(
      `SELECT last_file_sha256 FROM scheduled_imports WHERE id = $1::uuid`,
      parent.scheduled_import_id,
    );

    if (sch?.last_file_sha256 === input.fileSha256) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE scheduled_import_runs
         SET state = 'SKIPPED_NO_CHANGE',
             file_sha256 = $2,
             completed_at = now()
         WHERE id = $1::uuid`,
        input.runId,
        input.fileSha256,
      );
      return;
    }

    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_import_runs
       SET state = 'COMPLETED',
           file_sha256 = $2,
           rows_total = $3,
           rows_inserted = $4,
           rows_updated = $5,
           rows_skipped = $6,
           rows_errored = $7,
           completed_at = now()
       WHERE id = $1::uuid`,
      input.runId,
      input.fileSha256,
      input.rowsTotal,
      input.rowsInserted,
      input.rowsUpdated,
      input.rowsSkipped,
      input.rowsErrored,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_imports SET last_file_sha256 = $2 WHERE id = $1::uuid`,
      parent.scheduled_import_id,
      input.fileSha256,
    );
  }

  async failRun(input: { runId: string; error: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_import_runs
       SET state = 'FAILED', error_message = $2, completed_at = now()
       WHERE id = $1::uuid`,
      input.runId,
      input.error.slice(0, 2000),
    );
  }
}

// ---------- Helpers --------------------------------------------------------

function validateSourceConfig(kind: SourceKind, config: Record<string, unknown>): void {
  switch (kind) {
    case 'S3':
      if (!config.bucket || !config.key) {
        throw new BadRequestException('S3 source requires bucket + key');
      }
      break;
    case 'SFTP':
      if (!config.host || !config.path) {
        throw new BadRequestException('SFTP source requires host + path');
      }
      break;
    case 'HTTPS_GET':
      if (!config.url || typeof config.url !== 'string' || !/^https:\/\//i.test(config.url)) {
        throw new BadRequestException('HTTPS_GET source requires an https url');
      }
      break;
  }
}

function validateCron(expr: string): void {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new BadRequestException('cron must be 5 fields (min hour dom month dow)');
  }
  for (const part of parts) {
    if (!/^[\d*,\-/]+$/.test(part)) {
      throw new BadRequestException(`invalid cron field "${part}"`);
    }
  }
}

// Minimal next-firing computation: walks one minute at a time starting
// at `after`, returns the first minute the expression matches. Good
// enough for cron resolution down to the minute; not a full cronx
// implementation (no @daily, no L for "last day", etc.).
function nextFiringAfter(after: Date, expr: string): Date {
  const parts = expr.trim().split(/\s+/);
  const [mins, hours, dom, months, dow] = parts;
  let cursor = new Date(after.getTime() + 60_000);
  cursor.setSeconds(0, 0);
  for (let i = 0; i < 60 * 24 * 366; i++) {
    if (
      matchField(cursor.getUTCMinutes(), mins, 0, 59) &&
      matchField(cursor.getUTCHours(), hours, 0, 23) &&
      matchField(cursor.getUTCDate(), dom, 1, 31) &&
      matchField(cursor.getUTCMonth() + 1, months, 1, 12) &&
      matchField(cursor.getUTCDay(), dow, 0, 6)
    ) {
      return cursor;
    }
    cursor = new Date(cursor.getTime() + 60_000);
  }
  return cursor;
}

function matchField(value: number, field: string, min: number, max: number): boolean {
  for (const piece of field.split(',')) {
    if (piece === '*') return true;
    const stepMatch = piece.match(/^(\*|\d+(?:-\d+)?)\/(\d+)$/);
    if (stepMatch) {
      const [, range, stepRaw] = stepMatch;
      const step = Number(stepRaw);
      const [lo, hi] = range === '*' ? [min, max] : range.split('-').map(Number);
      const hiVal = hi ?? lo;
      if (value < lo || value > hiVal) continue;
      if ((value - lo) % step === 0) return true;
      continue;
    }
    if (piece.includes('-')) {
      const [lo, hi] = piece.split('-').map(Number);
      if (value >= lo && value <= hi) return true;
      continue;
    }
    if (Number(piece) === value) return true;
  }
  return false;
}

interface RawImport {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  source_kind: SourceKind;
  source_config: Record<string, unknown>;
  file_format: FileFormat;
  csv_mapping_id: string | null;
  cron_expr: string;
  timezone: string;
  enabled: boolean;
  next_run_at: Date | null;
  last_run_at: Date | null;
  last_file_sha256: string | null;
  created_at: Date;
  updated_at: Date;
}

interface RawRun {
  id: string;
  scheduled_import_id: string;
  state: RunState;
  file_sha256: string | null;
  rows_total: bigint | number | null;
  rows_inserted: bigint | number | null;
  rows_updated: bigint | number | null;
  rows_skipped: bigint | number | null;
  rows_errored: bigint | number | null;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

function toImport(r: RawImport): ScheduledImport {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    sourceKind: r.source_kind,
    sourceConfig: r.source_config,
    fileFormat: r.file_format,
    csvMappingId: r.csv_mapping_id,
    cronExpr: r.cron_expr,
    timezone: r.timezone,
    enabled: r.enabled,
    nextRunAt: r.next_run_at?.toISOString() ?? null,
    lastRunAt: r.last_run_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toRun(r: RawRun): ImportRun {
  return {
    id: r.id,
    scheduledImportId: r.scheduled_import_id,
    state: r.state,
    fileSha256: r.file_sha256,
    rowsTotal: r.rows_total === null ? null : Number(r.rows_total),
    rowsInserted: r.rows_inserted === null ? null : Number(r.rows_inserted),
    rowsUpdated: r.rows_updated === null ? null : Number(r.rows_updated),
    rowsSkipped: r.rows_skipped === null ? null : Number(r.rows_skipped),
    rowsErrored: r.rows_errored === null ? null : Number(r.rows_errored),
    errorMessage: r.error_message,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
