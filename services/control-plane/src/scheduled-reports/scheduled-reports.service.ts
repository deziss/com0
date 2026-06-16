// Scheduled digest reports.
//
// We render a weekly / daily / monthly digest of project activity and
// email it to a list of recipients. The render reads from the same
// realtime-tiles + DLQ + cost rollups the dashboard does, so the email
// matches what the operator sees on Monday morning.
//
// Cron parsing is intentionally minimal — we accept the standard 5-
// field expression with `* / , -` operators. That's enough to express
// "every Monday at 09:00 UTC" / "every weekday morning" / "the first
// of the month". Anything fancier (`@weekly`, `?`) is rejected with a
// helpful error.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ReportSection =
  | 'volume'           // sends per channel + delta vs prior week
  | 'deliverability'   // bounce / complaint / failure rate
  | 'top_failures'     // top 10 failing webhooks / DLQ rows
  | 'cost'             // spend by channel + anomalies
  | 'sla'              // SLA breaches
  | 'agents'           // agent runs + cost
  | 'security';        // audit chain status, impersonation sessions

const DEFAULT_SECTIONS: ReportSection[] = ['volume', 'deliverability', 'top_failures', 'cost', 'sla'];

export interface ScheduledReport {
  id: string;
  name: string;
  sections: ReportSection[];
  cronExpr: string;
  recipients: string[];
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
}

export interface ReportDelivery {
  id: string;
  reportId: string;
  periodStart: string;
  periodEnd: string;
  recipients: string[];
  deliveredCount: number;
  failedCount: number;
  deliveredAt: string;
}

@Injectable()
export class ScheduledReportsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<ScheduledReport[]> {
    type Row = RawReport;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM scheduled_reports
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
    return rows.map(toReport);
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    name: string;
    sections?: ReportSection[];
    cronExpr: string;
    recipients: string[];
    createdBy: string;
  }): Promise<ScheduledReport> {
    if (!input.recipients.length) {
      throw new BadRequestException('at least one recipient required');
    }
    const dedupedRecipients = Array.from(
      new Set(input.recipients.map((r) => r.trim().toLowerCase())),
    );
    for (const r of dedupedRecipients) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r)) {
        throw new BadRequestException(`invalid recipient email: ${r}`);
      }
    }
    const validatedSections = input.sections?.length ? input.sections : DEFAULT_SECTIONS;
    validateCron(input.cronExpr);
    const nextRun = nextFiringAfter(new Date(), input.cronExpr);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO scheduled_reports
        (id, tenant_id, project_id, name, sections, cron_expr, recipients,
         enabled, next_run_at, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::text[], $6, $7::text[],
               TRUE, $8, $9::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      validatedSections,
      input.cronExpr,
      dedupedRecipients,
      nextRun,
      input.createdBy,
    );
    return this.get(input.tenantId, id);
  }

  async toggle(
    tenantId: string,
    id: string,
    enabled: boolean,
  ): Promise<ScheduledReport> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE scheduled_reports SET enabled = $1, updated_at = now()
       WHERE id = $2::uuid AND tenant_id = $3::uuid`,
      enabled,
      id,
      tenantId,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM scheduled_reports WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  async get(tenantId: string, id: string): Promise<ScheduledReport> {
    type Row = RawReport;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM scheduled_reports WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('report not found');
    return toReport(rows[0]);
  }

  // ---------- Worker hot path -------------------------------------------
  //
  // The cron worker calls these every minute. claimDue() returns the
  // next batch of reports whose next_run_at has passed, marks them as
  // claimed (next_run_at slid forward to prevent double-claim), and
  // hands them to the renderer.

  async claimDue(limit = 25): Promise<ScheduledReport[]> {
    type Row = RawReport;
    // We update next_run_at to a placeholder ~5 minutes ahead so a
    // concurrent worker can't pick the same row up while we render.
    // The renderer-side recordDelivery() then sets the real next slot.
    const placeholder = new Date(Date.now() + 5 * 60_000);
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH due AS (
         SELECT id FROM scheduled_reports
         WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= now()
         ORDER BY next_run_at ASC
         FOR UPDATE SKIP LOCKED LIMIT $1
       )
       UPDATE scheduled_reports
       SET next_run_at = $2
       FROM due
       WHERE scheduled_reports.id = due.id
       RETURNING scheduled_reports.*`,
      Math.min(Math.max(limit, 1), 100),
      placeholder,
    );
    return rows.map(toReport);
  }

  async recordDelivery(input: {
    reportId: string;
    periodStart: string;
    periodEnd: string;
    renderedHtml: string;
    renderedText: string;
    recipients: string[];
    deliveredCount: number;
    failedCount: number;
  }): Promise<void> {
    const now = new Date();
    // Recompute next firing with the *real* schedule.
    type Row = { cron_expr: string };
    const reports = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT cron_expr FROM scheduled_reports WHERE id = $1::uuid LIMIT 1`,
      input.reportId,
    );
    const next = reports[0] ? nextFiringAfter(now, reports[0].cron_expr) : null;
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `INSERT INTO scheduled_report_deliveries
          (report_id, period_start, period_end, rendered_html, rendered_text,
           recipients, delivered_count, failed_count)
         VALUES ($1::uuid, $2::timestamptz, $3::timestamptz, $4, $5, $6::text[], $7, $8)`,
        input.reportId,
        input.periodStart,
        input.periodEnd,
        input.renderedHtml,
        input.renderedText,
        input.recipients,
        input.deliveredCount,
        input.failedCount,
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE scheduled_reports
         SET last_run_at = now(), next_run_at = $1, updated_at = now()
         WHERE id = $2::uuid`,
        next,
        input.reportId,
      ),
    ]);
  }

  // The worker needs tenant/project to scope analytics queries; ScheduledReport
  // omits them from the public DTO, so resolve them by id here.
  async scopeOf(reportId: string): Promise<{ tenantId: string; projectId: string }> {
    type Row = { tenant_id: string; project_id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, project_id FROM scheduled_reports WHERE id = $1::uuid LIMIT 1`,
      reportId,
    );
    if (!rows[0]) throw new NotFoundException('report not found');
    return { tenantId: rows[0].tenant_id, projectId: rows[0].project_id };
  }

  async deliveriesFor(tenantId: string, reportId: string, limit = 30): Promise<ReportDelivery[]> {
    await this.get(tenantId, reportId);          // tenant scope check
    type Row = {
      id: string;
      report_id: string;
      period_start: Date;
      period_end: Date;
      recipients: string[];
      delivered_count: number;
      failed_count: number;
      delivered_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, report_id, period_start, period_end, recipients,
              delivered_count, failed_count, delivered_at
       FROM scheduled_report_deliveries
       WHERE report_id = $1::uuid
       ORDER BY delivered_at DESC LIMIT $2`,
      reportId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map((r) => ({
      id: r.id,
      reportId: r.report_id,
      periodStart: r.period_start.toISOString(),
      periodEnd: r.period_end.toISOString(),
      recipients: r.recipients,
      deliveredCount: r.delivered_count,
      failedCount: r.failed_count,
      deliveredAt: r.delivered_at.toISOString(),
    }));
  }
}

// ---------- Cron parsing (minimal, exception-on-error) --------------------
//
// The full crontab spec includes weekday + month names, ranges with
// step values, and special strings like `@weekly`. We accept the
// vanilla 5-field form with numbers, lists (`,`), ranges (`-`), and
// step (`*/N`). Anything else throws — a confused cron is worse than
// a missing one because the recipient never finds out their report
// stopped.

function validateCron(expr: string): void {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new BadRequestException(`cron must have 5 fields (got ${parts.length}): "${expr}"`);
  }
  const ranges: [number, number][] = [
    [0, 59], // minute
    [0, 23], // hour
    [1, 31], // day of month
    [1, 12], // month
    [0, 6],  // day of week (Sun=0)
  ];
  for (let i = 0; i < 5; i++) {
    if (!validateField(parts[i], ranges[i])) {
      throw new BadRequestException(`invalid cron field "${parts[i]}" (position ${i + 1})`);
    }
  }
}

function validateField(field: string, [lo, hi]: [number, number]): boolean {
  if (field === '*') return true;
  for (const seg of field.split(',')) {
    if (seg.includes('/')) {
      const [base, step] = seg.split('/');
      if (!/^\d+$/.test(step)) return false;
      const stepNum = Number(step);
      if (stepNum <= 0) return false;
      if (base !== '*' && !inRange(base, lo, hi)) return false;
      continue;
    }
    if (!inRange(seg, lo, hi)) return false;
  }
  return true;
}

function inRange(seg: string, lo: number, hi: number): boolean {
  if (seg.includes('-')) {
    const [a, b] = seg.split('-').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) && a >= lo && b <= hi && a <= b;
  }
  if (!/^\d+$/.test(seg)) return false;
  const n = Number(seg);
  return n >= lo && n <= hi;
}

function nextFiringAfter(after: Date, expr: string): Date {
  // Linear search forward minute-by-minute, capped at 366 days. The
  // worker runs every minute so a real cron will land within a few
  // hours; the cap protects against malformed expressions.
  const start = new Date(after);
  start.setUTCSeconds(0, 0);
  start.setUTCMinutes(start.getUTCMinutes() + 1);
  const max = new Date(start.getTime() + 366 * 24 * 60 * 60 * 1000);
  const cursor = new Date(start);
  const parts = expr.trim().split(/\s+/);
  while (cursor <= max) {
    if (
      matches(parts[0], cursor.getUTCMinutes(), 0, 59) &&
      matches(parts[1], cursor.getUTCHours(), 0, 23) &&
      matches(parts[2], cursor.getUTCDate(), 1, 31) &&
      matches(parts[3], cursor.getUTCMonth() + 1, 1, 12) &&
      matches(parts[4], cursor.getUTCDay(), 0, 6)
    ) {
      return cursor;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return cursor;
}

function matches(field: string, value: number, lo: number, hi: number): boolean {
  if (field === '*') return true;
  for (const seg of field.split(',')) {
    if (seg.includes('/')) {
      const [base, stepStr] = seg.split('/');
      const step = Number(stepStr);
      if (base === '*') {
        if ((value - lo) % step === 0) return true;
      } else if (base.includes('-')) {
        const [a, b] = base.split('-').map(Number);
        if (value >= a && value <= b && (value - a) % step === 0) return true;
      } else {
        const a = Number(base);
        if (value >= a && (value - a) % step === 0) return true;
      }
      continue;
    }
    if (seg.includes('-')) {
      const [a, b] = seg.split('-').map(Number);
      if (value >= a && value <= b) return true;
      continue;
    }
    if (Number(seg) === value) return true;
  }
  void lo;
  void hi;
  return false;
}

// ---------- Mapping --------------------------------------------------------

interface RawReport {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  sections: string[];
  cron_expr: string;
  recipients: string[];
  enabled: boolean;
  last_run_at: Date | null;
  next_run_at: Date | null;
  created_at: Date;
}

function toReport(r: RawReport): ScheduledReport {
  return {
    id: r.id,
    name: r.name,
    sections: r.sections as ReportSection[],
    cronExpr: r.cron_expr,
    recipients: r.recipients,
    enabled: r.enabled,
    lastRunAt: r.last_run_at?.toISOString() ?? null,
    nextRunAt: r.next_run_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}
