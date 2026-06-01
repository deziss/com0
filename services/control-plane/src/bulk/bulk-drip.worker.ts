import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { BulkService } from './bulk.service.js';
import { MessageService } from '../messaging/message.service.js';

// Periodic drip-runner for bulk jobs.
//
// BulkService.claimReady() returns rows that are due to send under the
// per-job rate-per-minute schedule. This worker drives the poll, fetches
// each row's job context (tenant_id, project_id, channel, template_id)
// via a small per-tick cache, calls MessageService.enqueue, and updates
// the row to SENT (with messageId) or FAILED (with the error message).
//
// Multi-replica safe: claimReady() uses FOR UPDATE SKIP LOCKED on the
// bulk_job_rows queue.
//
// Cadence: 30 s default. Tight cadence so the per-job rate-per-minute
// schedule is honored without long-tail latency.
//
// Opt out with COM0_BULK_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 30_000;

interface JobContext {
  tenantId: string;
  projectId: string;
  channel: string;
  templateId: string | null;
}

@Injectable()
export class BulkDripWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(BulkDripWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly bulk: BulkService,
    private readonly messages: MessageService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_BULK_WORKER_DISABLED === 'true') {
      this.log.log('bulk drip worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`bulk drip worker starting (interval=${intervalMs}ms)`);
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
      const due = await this.bulk.claimReady(200);
      if (due.length === 0) {
        this.running = false;
        return;
      }
      // Cache job context per tick so N rows from the same job cost
      // exactly one SELECT, not N.
      const jobCache = new Map<string, JobContext | null>();
      let sent = 0;
      let failed = 0;
      for (const row of due) {
        let ctx = jobCache.get(row.jobId);
        if (ctx === undefined) {
          ctx = await this.loadJob(row.jobId);
          jobCache.set(row.jobId, ctx);
        }
        if (!ctx) {
          await this.bulk
            .markRowFailed(row.rowId, 'job_missing', 'parent bulk job not found')
            .catch(() => undefined);
          failed++;
          continue;
        }
        try {
          const msg = await this.messages.enqueue({
            tenantId: ctx.tenantId,
            projectId: ctx.projectId,
            channel: ctx.channel,
            to: row.recipient,
            templateId: ctx.templateId ?? undefined,
            templateVariables: row.variables,
            idempotencyKey: row.idempotencyKey,
            metadata: { bulkJobId: row.jobId, bulkRowId: row.rowId },
          });
          await this.bulk.markRowSent(row.rowId, msg.id).catch(() => undefined);
          sent++;
        } catch (err) {
          await this.bulk
            .markRowFailed(row.rowId, 'enqueue_error', (err as Error).message ?? 'unknown')
            .catch(() => undefined);
          failed++;
        }
      }
      this.log.log(`bulk tick: drained=${due.length} sent=${sent} failed=${failed}`);
    } catch (err) {
      this.log.warn(`bulk tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async loadJob(jobId: string): Promise<JobContext | null> {
    type Row = {
      tenant_id: string;
      project_id: string;
      channel: string;
      template_id: string | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, project_id, channel, template_id
         FROM bulk_jobs WHERE id = $1::uuid LIMIT 1`,
      jobId,
    );
    if (!rows[0]) return null;
    return {
      tenantId: rows[0].tenant_id,
      projectId: rows[0].project_id,
      channel: rows[0].channel,
      templateId: rows[0].template_id,
    };
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_BULK_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
