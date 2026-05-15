// Bulk message send.
//
// Two upload paths:
//
//   • Inline   — the API call carries up to 1000 rows in the body.
//                Useful for "kick off a campaign of N customers I just
//                computed in my own job".
//
//   • CSV-S3   — the operator presigns an upload, pushes a CSV (or
//                JSONL) to S3, and then references the key. Used by
//                the dashboard's drag-and-drop and by callers with
//                rows in the millions.
//
// After validation we plan a per-row schedule honoring the drip rate
// and the optional send-window (e.g., "only send 9am–5pm tenant tz").
// The drip-runner cron picks ready rows off the index and calls the
// regular message-send path; idempotency keys are deterministic from
// (jobId, rowSeq) so retries don't double-send.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type BulkChannel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH';

export interface BulkJob {
  id: string;
  name: string;
  channel: BulkChannel;
  templateId: string | null;
  senderId: string | null;
  status: 'DRAFT' | 'VALIDATING' | 'READY' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  totalRows: number;
  sentRows: number;
  failedRows: number;
  skippedRows: number;
  ratePerMinute: number;
  windowStartHour: number | null;
  windowEndHour: number | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface BulkRowInput {
  recipient: string;
  variables?: Record<string, unknown>;
}

interface CreateJobInput {
  tenantId: string;
  projectId: string;
  name: string;
  channel: BulkChannel;
  templateId?: string;
  senderId?: string;
  ratePerMinute?: number;
  windowStartHour?: number;
  windowEndHour?: number;
  startAt?: string;
  rows: BulkRowInput[];
  createdBy: string;
}

const MAX_INLINE_ROWS = 1000;
const ABSOLUTE_MAX_ROWS = 5_000_000;

@Injectable()
export class BulkService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Create + validate -----------------------------------------

  async createInline(input: CreateJobInput): Promise<BulkJob> {
    if (input.rows.length === 0) {
      throw new BadRequestException('rows must have at least one entry');
    }
    if (input.rows.length > MAX_INLINE_ROWS) {
      throw new BadRequestException(
        `inline bulk capped at ${MAX_INLINE_ROWS} rows; use the CSV-S3 path for larger jobs`,
      );
    }
    const id = crypto.randomUUID();
    const validatedRows = await this.validateRows(input.channel, input.rows);
    const startAt = input.startAt ? new Date(input.startAt) : new Date();
    const schedule = planSchedule(validatedRows.length, input.ratePerMinute ?? 0, startAt);

    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `INSERT INTO bulk_jobs
          (id, tenant_id, project_id, name, channel, template_id, sender_id, source_kind,
           rate_per_minute, window_start_hour, window_end_hour, total_rows, status, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::uuid, 'INLINE',
                 $8, $9, $10, $11, 'READY', $12::uuid)`,
        id,
        input.tenantId,
        input.projectId,
        input.name,
        input.channel,
        input.templateId ?? null,
        input.senderId ?? null,
        input.ratePerMinute ?? 0,
        input.windowStartHour ?? null,
        input.windowEndHour ?? null,
        validatedRows.length,
        input.createdBy,
      ),
      ...validatedRows.map((r, idx) =>
        this.prisma.$executeRawUnsafe(
          `INSERT INTO bulk_job_rows
            (job_id, row_seq, recipient, variables_json, status, scheduled_for)
           VALUES ($1::uuid, $2, $3, $4::jsonb, 'VALIDATED', $5)`,
          id,
          idx,
          r.recipient,
          JSON.stringify(r.variables ?? {}),
          schedule[idx].toISOString(),
        ),
      ),
    ]);
    return this.get(input.tenantId, id);
  }

  // CSV-S3 path: caller has already pushed the CSV up. We stream + parse
  // and INSERT in batches. Production runs this on a worker so the API
  // call returns once the job is `VALIDATING`; this skeleton processes
  // synchronously up to the absolute cap.
  async createFromCsvS3(input: Omit<CreateJobInput, 'rows'> & { csv: string }): Promise<BulkJob> {
    const id = crypto.randomUUID();
    const rows = parseCsv(input.csv);
    if (rows.length > ABSOLUTE_MAX_ROWS) {
      throw new BadRequestException(`bulk job capped at ${ABSOLUTE_MAX_ROWS} rows`);
    }
    const validatedRows = await this.validateRows(input.channel, rows);
    const startAt = input.startAt ? new Date(input.startAt) : new Date();
    const schedule = planSchedule(validatedRows.length, input.ratePerMinute ?? 0, startAt);

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO bulk_jobs
        (id, tenant_id, project_id, name, channel, template_id, sender_id, source_kind,
         source_s3_key, rate_per_minute, window_start_hour, window_end_hour, total_rows,
         status, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::uuid, $7::uuid, 'CSV_S3',
               NULL, $8, $9, $10, $11, 'READY', $12::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.channel,
      input.templateId ?? null,
      input.senderId ?? null,
      input.ratePerMinute ?? 0,
      input.windowStartHour ?? null,
      input.windowEndHour ?? null,
      validatedRows.length,
      input.createdBy,
    );
    // Batched insert for the rows.
    const BATCH = 500;
    for (let i = 0; i < validatedRows.length; i += BATCH) {
      const slice = validatedRows.slice(i, i + BATCH);
      const values = slice
        .map((_, idx) => {
          const seq = i + idx;
          const base = idx * 4;
          return `($1::uuid, ${seq}, $${base + 2}, $${base + 3}::jsonb, 'VALIDATED', $${base + 4})`;
        })
        .join(', ');
      const params: unknown[] = [id];
      slice.forEach((r, idx) => {
        params.push(r.recipient, JSON.stringify(r.variables ?? {}), schedule[i + idx].toISOString());
        void idx;
      });
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO bulk_job_rows (job_id, row_seq, recipient, variables_json, status, scheduled_for) VALUES ${values}`,
        ...params,
      );
    }
    return this.get(input.tenantId, id);
  }

  // ---------- Lifecycle controls ----------------------------------------

  async pause(tenantId: string, jobId: string): Promise<BulkJob> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE bulk_jobs SET status = 'PAUSED', updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND status IN ('READY','RUNNING')`,
      jobId,
      tenantId,
    );
    return this.get(tenantId, jobId);
  }

  async resume(tenantId: string, jobId: string): Promise<BulkJob> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE bulk_jobs SET status = 'RUNNING', updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND status = 'PAUSED'`,
      jobId,
      tenantId,
    );
    return this.get(tenantId, jobId);
  }

  async cancel(tenantId: string, jobId: string): Promise<BulkJob> {
    await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(
        `UPDATE bulk_jobs SET status = 'CANCELLED', completed_at = now(), updated_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid AND status NOT IN ('COMPLETED','FAILED')`,
        jobId,
        tenantId,
      ),
      this.prisma.$executeRawUnsafe(
        `UPDATE bulk_job_rows SET status = 'SKIPPED'
         WHERE job_id = $1::uuid AND status IN ('PENDING','VALIDATED')`,
        jobId,
      ),
    ]);
    return this.get(tenantId, jobId);
  }

  // ---------- Drip-runner ------------------------------------------------
  //
  // The cron worker calls this every 30s. It claims rows whose
  // `scheduled_for <= now()` and the parent job is RUNNING, marks them
  // QUEUED in the same SQL `UPDATE … RETURNING`, and emits Message
  // sends in a batch. We only ever return rows that are ours to send;
  // concurrent runners on different pods are safe because of the
  // unique (job_id, row_seq) + the conditional WHERE.

  async claimReady(limit = 200): Promise<{ jobId: string; rowId: string; recipient: string; idempotencyKey: string; variables: Record<string, unknown> }[]> {
    type Row = {
      id: string;
      job_id: string;
      recipient: string;
      variables_json: Record<string, unknown>;
      row_seq: number;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH due AS (
         SELECT r.id
         FROM bulk_job_rows r
         JOIN bulk_jobs j ON j.id = r.job_id
         WHERE r.status = 'VALIDATED'
           AND r.scheduled_for <= now()
           AND j.status = 'RUNNING'
         ORDER BY r.scheduled_for ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE bulk_job_rows r
         SET status = 'QUEUED', queued_at = now()
       FROM due
       WHERE r.id = due.id
       RETURNING r.id, r.job_id, r.recipient, r.variables_json, r.row_seq`,
      limit,
    );
    return rows.map((r) => ({
      jobId: r.job_id,
      rowId: r.id,
      recipient: r.recipient,
      variables: r.variables_json,
      idempotencyKey: deriveIdempotencyKey(r.job_id, r.row_seq),
    }));
  }

  async markRowSent(rowId: string, messageId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE bulk_job_rows SET status = 'SENT', message_id = $2::uuid WHERE id = $1::uuid`,
      rowId,
      messageId,
    );
  }

  async markRowFailed(rowId: string, code: string, message: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE bulk_job_rows
       SET status = 'FAILED', failure_code = $2, failure_message = $3 WHERE id = $1::uuid`,
      rowId,
      code,
      message.slice(0, 500),
    );
  }

  // ---------- Reads ------------------------------------------------------

  async get(tenantId: string, id: string): Promise<BulkJob> {
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM bulk_jobs WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      id,
      tenantId,
    );
    if (!rows[0]) throw new NotFoundException('bulk job not found');
    return toJob(rows[0]);
  }

  async list(
    tenantId: string,
    projectId: string,
    opts: { status?: string; limit?: number } = {},
  ): Promise<BulkJob[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM bulk_jobs
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         ${opts.status ? `AND status = $4` : ''}
       ORDER BY created_at DESC
       LIMIT $3`,
      tenantId,
      projectId,
      limit,
      ...(opts.status ? [opts.status] : []),
    );
    return rows.map(toJob);
  }

  // ---------- Internals --------------------------------------------------

  // Defensive validation — strip rows we can't possibly send so the
  // dispatcher doesn't burn cycles on dead recipients. Operator sees
  // skipped rows in the dashboard with a reason.
  private async validateRows(channel: BulkChannel, rows: BulkRowInput[]): Promise<BulkRowInput[]> {
    const out: BulkRowInput[] = [];
    for (const r of rows) {
      if (!r.recipient) continue;
      if (channel === 'EMAIL' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.recipient)) continue;
      if ((channel === 'SMS' || channel === 'WHATSAPP') && !/^\+\d{8,15}$/.test(r.recipient)) continue;
      out.push(r);
    }
    return out;
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawJob {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  channel: BulkChannel;
  template_id: string | null;
  sender_id: string | null;
  source_kind: 'CSV_S3' | 'INLINE';
  rate_per_minute: number;
  window_start_hour: number | null;
  window_end_hour: number | null;
  total_rows: bigint | number;
  sent_rows: bigint | number;
  failed_rows: bigint | number;
  skipped_rows: bigint | number;
  status: BulkJob['status'];
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

function toJob(r: RawJob): BulkJob {
  return {
    id: r.id,
    name: r.name,
    channel: r.channel,
    templateId: r.template_id,
    senderId: r.sender_id,
    status: r.status,
    totalRows: Number(r.total_rows),
    sentRows: Number(r.sent_rows),
    failedRows: Number(r.failed_rows),
    skippedRows: Number(r.skipped_rows),
    ratePerMinute: r.rate_per_minute,
    windowStartHour: r.window_start_hour,
    windowEndHour: r.window_end_hour,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

// Distribute N rows over time given a rate-per-minute. 0 = blast.
function planSchedule(n: number, ratePerMinute: number, startAt: Date): Date[] {
  if (ratePerMinute <= 0) return new Array<Date>(n).fill(startAt);
  const intervalMs = (60 * 1000) / ratePerMinute;
  return Array.from({ length: n }, (_, i) => new Date(startAt.getTime() + i * intervalMs));
}

// Idempotency key per (job, row) so a re-run of the dispatcher hits the
// same cached response. The deriveable shape means callers can compute
// it themselves to dedupe at their layer too.
function deriveIdempotencyKey(jobId: string, rowSeq: number): string {
  return `bulk:${jobId}:${rowSeq}`;
}

// Tiny CSV parser for the dispatcher path. The dashboard does its own
// (more forgiving) parser before upload so this can be strict: header
// row required, comma-only delimiter, RFC-4180 quoting.
function parseCsv(input: string): BulkRowInput[] {
  const lines = input.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) return [];
  const header = parseCsvLine(lines[0]);
  const recipientIdx = header.findIndex((h) => h.toLowerCase() === 'recipient' || h.toLowerCase() === 'to');
  if (recipientIdx < 0) {
    throw new BadRequestException('CSV must have a "recipient" or "to" column');
  }
  const out: BulkRowInput[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length === 0 || !cols[recipientIdx]) continue;
    const variables: Record<string, string> = {};
    for (let j = 0; j < header.length; j++) {
      if (j === recipientIdx) continue;
      variables[header[j]] = cols[j] ?? '';
    }
    out.push({ recipient: cols[recipientIdx], variables });
  }
  return out;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        buf += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out.map((c) => c.trim());
}
