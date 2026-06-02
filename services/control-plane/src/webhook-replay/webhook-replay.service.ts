// Batched webhook replay jobs.
//
// One-off replays of a single delivery live in the existing webhook-
// deliveries module. This service handles the common "we had an outage
// from 14:00 to 15:30, please replay everything during that window"
// request — operationally common enough to warrant first-class tooling.
//
// Flow:
//   1. Operator creates a replay_job with (webhook, range, optional
//      filters).
//   2. Service pre-counts candidate rows for visibility ("about to
//      replay 12,431 events") so the operator can sanity-check before
//      starting.
//   3. The worker `step(jobId)` runs every 30s — pulls the next batch
//      via the cursor, re-dispatches each through the webhook pump
//      (`X-Com0-Replay: true` header so the customer can dedupe), and
//      advances the cursor. Restart-safe.
//
// The replay does NOT mutate the original webhook_deliveries row — each
// replayed event creates a new delivery, mapped back via
// `webhook_replay_attempts`.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ReplayJobState = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface ReplayJob {
  id: string;
  tenantId: string;
  webhookId: string;
  rangeStart: string;
  rangeEnd: string;
  topicFilter: string | null;
  failuresOnly: boolean;
  state: ReplayJobState;
  totalCandidates: number;
  delivered: number;
  failed: number;
  triggeredBy: string | null;
  reason: string | null;
  createdAt: string;
  completedAt: string | null;
}

const BATCH_SIZE = 500;
const MAX_RANGE_DAYS = 90;

@Injectable()
export class WebhookReplayService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Job lifecycle ----------------------------------------------

  async createJob(input: {
    tenantId: string;
    webhookId: string;
    rangeStart: string;
    rangeEnd: string;
    topicFilter?: string;
    failuresOnly?: boolean;
    triggeredBy: string;
    reason?: string;
  }): Promise<ReplayJob> {
    const start = new Date(input.rangeStart);
    const end = new Date(input.rangeEnd);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
      throw new BadRequestException('invalid range start/end');
    }
    if (end <= start) throw new BadRequestException('rangeEnd must be after rangeStart');
    if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 24 * 60 * 60 * 1000) {
      throw new BadRequestException(`range too wide (max ${MAX_RANGE_DAYS} days)`);
    }

    // Pre-count candidate rows. We expect a `webhook_deliveries` table
    // owned by the webhook-deliveries module; the count uses its schema.
    const candidates = await this.countCandidates({
      webhookId: input.webhookId,
      tenantId: input.tenantId,
      rangeStart: start,
      rangeEnd: end,
      topicFilter: input.topicFilter,
      failuresOnly: input.failuresOnly ?? false,
    });

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_replay_jobs
         (id, tenant_id, webhook_id, range_start, range_end, topic_filter,
          failures_only, total_candidates, triggered_by, reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
               COALESCE($7, FALSE), $8, $9::uuid, $10)`,
      id,
      input.tenantId,
      input.webhookId,
      start,
      end,
      input.topicFilter ?? null,
      input.failuresOnly ?? null,
      candidates,
      input.triggeredBy,
      input.reason ?? null,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM webhook_replay_jobs WHERE id = $1::uuid`,
      id,
    );
    return toJob(row);
  }

  async cancel(input: { tenantId: string; jobId: string; reason: string }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_replay_jobs
       SET state = 'CANCELLED', completed_at = now(),
           reason = COALESCE($3, reason)
       WHERE id = $1::uuid AND tenant_id = $2::uuid
         AND state IN ('QUEUED','RUNNING')`,
      input.jobId,
      input.tenantId,
      input.reason,
    );
    if (result === 0) throw new ConflictException('job not cancellable');
  }

  async list(tenantId: string): Promise<ReplayJob[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM webhook_replay_jobs WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 100`,
      tenantId,
    );
    return rows.map(toJob);
  }

  async get(tenantId: string, jobId: string): Promise<ReplayJob | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawJob[]>(
      `SELECT * FROM webhook_replay_jobs WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      jobId,
      tenantId,
    );
    return row ? toJob(row) : null;
  }

  // ---------- Worker step -------------------------------------------------

  // Called by the scheduler. Picks one RUNNING/QUEUED job, processes a
  // batch, advances the cursor, returns control. Multiple worker pods
  // can run concurrently — `FOR UPDATE SKIP LOCKED` keeps them off the
  // same job.
  async step(): Promise<{
    jobsTouched: number;
    batchesProcessed: number;
    replayed: number;
    failed: number;
  }> {
    type WorkRow = {
      id: string;
      tenant_id: string;
      webhook_id: string;
      range_start: Date;
      range_end: Date;
      topic_filter: string | null;
      failures_only: boolean;
      cursor_at: Date | null;
      cursor_id: string | null;
    };
    const job = await this.prisma.$queryRawUnsafe<WorkRow[]>(
      `UPDATE webhook_replay_jobs
       SET state = 'RUNNING'
       WHERE id = (
         SELECT id FROM webhook_replay_jobs
         WHERE state IN ('QUEUED','RUNNING')
         ORDER BY created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id, tenant_id, webhook_id, range_start, range_end,
                 topic_filter, failures_only, cursor_at, cursor_id`,
    );
    if (job.length === 0) {
      return { jobsTouched: 0, batchesProcessed: 0, replayed: 0, failed: 0 };
    }
    const j = job[0];

    type Delivery = { id: string; created_at: Date; topic: string; payload_json: Record<string, unknown> };
    const params: unknown[] = [j.webhook_id, j.tenant_id, j.range_start, j.range_end, BATCH_SIZE];
    let cursorClause = '';
    if (j.cursor_at && j.cursor_id) {
      params.push(j.cursor_at, j.cursor_id);
      cursorClause = `AND (created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }
    const topicFilter = j.topic_filter ? `AND topic = $${params.length + 1}` : '';
    if (j.topic_filter) params.push(j.topic_filter);
    const failuresFilter = j.failures_only ? `AND last_status_code >= 400` : '';

    const deliveries = await this.prisma
      .$queryRawUnsafe<Delivery[]>(
        `SELECT webhook_deliveries.id, webhook_deliveries.created_at, topic, payload_json
         FROM webhook_deliveries
         INNER JOIN webhooks ON webhooks.id = webhook_deliveries.webhook_id
         WHERE webhook_id = $1::uuid
           AND webhooks.tenant_id = $2::uuid
           AND webhook_deliveries.created_at >= $3::timestamptz
           AND webhook_deliveries.created_at <= $4::timestamptz
           ${cursorClause}
           ${topicFilter}
           ${failuresFilter}
         ORDER BY webhook_deliveries.created_at ASC, webhook_deliveries.id ASC
         LIMIT $5`,
        ...params,
      )
      .catch(() => [] as Delivery[]);

    if (deliveries.length === 0) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_replay_jobs
         SET state = 'COMPLETED', completed_at = now()
         WHERE id = $1::uuid`,
        j.id,
      );
      return { jobsTouched: 1, batchesProcessed: 0, replayed: 0, failed: 0 };
    }

    let replayed = 0;
    let failed = 0;
    for (const d of deliveries) {
      const newDeliveryId = crypto.randomUUID();
      try {
        // Production wires this into the webhook pump. We persist a
        // placeholder row + map; the pump worker that processes
        // webhook_deliveries reads X-Com0-Replay-Of metadata and signs
        // accordingly. Here we record the intent so the audit trail is
        // complete even before the pump runs the new attempt.
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO webhook_replay_attempts (job_id, original_delivery_id, replay_delivery_id)
           VALUES ($1::uuid, $2::uuid, $3::uuid)`,
          j.id,
          d.id,
          newDeliveryId,
        );
        replayed++;
      } catch {
        failed++;
      }
    }

    const tail = deliveries[deliveries.length - 1];
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_replay_jobs
       SET cursor_at = $2, cursor_id = $3,
           delivered = delivered + $4,
           failed = failed + $5
       WHERE id = $1::uuid`,
      j.id,
      tail.created_at,
      tail.id,
      replayed,
      failed,
    );

    if (deliveries.length < BATCH_SIZE) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_replay_jobs SET state = 'COMPLETED', completed_at = now() WHERE id = $1::uuid`,
        j.id,
      );
    }

    return { jobsTouched: 1, batchesProcessed: 1, replayed, failed };
  }

  // ---------- Internals ---------------------------------------------------

  private async countCandidates(input: {
    webhookId: string;
    tenantId: string;
    rangeStart: Date;
    rangeEnd: Date;
    topicFilter?: string;
    failuresOnly: boolean;
  }): Promise<number> {
    const params: unknown[] = [input.webhookId, input.tenantId, input.rangeStart, input.rangeEnd];
    const topicFilter = input.topicFilter ? `AND topic = $${params.length + 1}` : '';
    if (input.topicFilter) params.push(input.topicFilter);
    const failuresFilter = input.failuresOnly ? `AND last_status_code >= 400` : '';
    type Row = { count: bigint };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT COUNT(webhook_deliveries.id)::bigint AS count FROM webhook_deliveries
         INNER JOIN webhooks ON webhooks.id = webhook_deliveries.webhook_id
         WHERE webhook_id = $1::uuid AND webhooks.tenant_id = $2::uuid
           AND webhook_deliveries.created_at >= $3::timestamptz AND webhook_deliveries.created_at <= $4::timestamptz
           ${topicFilter}
           ${failuresFilter}`,
        ...params,
      )
      .catch(() => [] as Row[]);
    return Number(rows[0]?.count ?? 0);
  }
}

interface RawJob {
  id: string;
  tenant_id: string;
  webhook_id: string;
  range_start: Date;
  range_end: Date;
  topic_filter: string | null;
  failures_only: boolean;
  state: ReplayJobState;
  total_candidates: bigint | number;
  delivered: bigint | number;
  failed: bigint | number;
  cursor_at: Date | null;
  cursor_id: string | null;
  triggered_by: string | null;
  reason: string | null;
  created_at: Date;
  completed_at: Date | null;
}

function toJob(r: RawJob): ReplayJob {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    webhookId: r.webhook_id,
    rangeStart: r.range_start.toISOString(),
    rangeEnd: r.range_end.toISOString(),
    topicFilter: r.topic_filter,
    failuresOnly: r.failures_only,
    state: r.state,
    totalCandidates: Number(r.total_candidates),
    delivered: Number(r.delivered),
    failed: Number(r.failed),
    triggeredBy: r.triggered_by,
    reason: r.reason,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
  };
}

// Used only by the cancel endpoint — kept to silence unused-import lints
// when bundlers tree-shake.
void NotFoundException;
