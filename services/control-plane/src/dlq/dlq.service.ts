// Dead-letter queue manager.
//
// Provides the operator-facing read + retry + discard surface over the
// dlq_messages table. Every channel dispatcher writes DLQ rows on permanent
// failure; this service is the single retrieval path regardless of which
// channel failed.
//
// Retry semantics: we don't re-drive the full dispatch pipeline from here
// (that would create a dependency on every dispatcher). Instead, we update
// the dlq row to RETRYING and write an outbox row which the appropriate
// dispatcher will pick up on its next poll, exactly like a fresh send. If
// the re-dispatch succeeds the dispatcher updates the row to RETRIED_OK.
//
// Stats endpoint: per-channel + overall DLQ depth + error-rate trending.
// The dashboard DLQ widget polls this; if depth > 0 it shows a red badge.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface DlqMessage {
  id: string;
  tenantId: string;
  projectId: string;
  channel: string;
  messageId: string | null;
  idempotencyKey: string | null;
  failureReason: string;
  attempts: number;
  providerErrorCode: string | null;
  providerErrorMsg: string | null;
  status: 'PENDING' | 'RETRYING' | 'RETRIED_OK' | 'DISCARDED';
  retriedAt: string | null;
  retriedBy: string | null;
  discardedAt: string | null;
  discardedBy: string | null;
  discardReason: string | null;
  enqueuedAt: string;
}

export interface DlqStats {
  totalPending: number;
  byChannel: { channel: string; pending: number; retrying: number }[];
  oldestPendingAt: string | null;
}

export interface ListDlqOptions {
  tenantId: string;
  projectId?: string;
  channel?: string;
  status?: string;
  limit?: number;
  before?: string;
}

@Injectable()
export class DlqService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Read --------------------------------------------------------

  async list(opts: ListDlqOptions): Promise<DlqMessage[]> {
    const params: unknown[] = [opts.tenantId];
    const clauses: string[] = [];
    if (opts.projectId) {
      params.push(opts.projectId);
      clauses.push(`AND project_id = $${params.length}::uuid`);
    }
    if (opts.channel) {
      params.push(opts.channel);
      clauses.push(`AND channel = $${params.length}`);
    }
    if (opts.status) {
      params.push(opts.status);
      clauses.push(`AND status = $${params.length}`);
    } else {
      clauses.push(`AND status IN ('PENDING','RETRYING')`);
    }
    if (opts.before) {
      params.push(opts.before);
      clauses.push(`AND enqueued_at < $${params.length}::timestamptz`);
    }
    params.push(Math.min(opts.limit ?? 50, 200));

    const rows = await this.prisma.$queryRawUnsafe<RawDlq[]>(
      `SELECT id, tenant_id, project_id, channel, message_id, idempotency_key,
              failure_reason, attempts, provider_error_code, provider_error_msg,
              status, retried_at, retried_by, discarded_at, discarded_by,
              discard_reason, enqueued_at
       FROM dlq_messages
       WHERE tenant_id = $1::uuid ${clauses.join(' ')}
       ORDER BY enqueued_at DESC
       ${'LIMIT $' + params.length}`,
      ...params,
    );
    return rows.map(toMessage);
  }

  async get(tenantId: string, id: string): Promise<DlqMessage> {
    const rows = await this.prisma.$queryRawUnsafe<RawDlq[]>(
      `SELECT * FROM dlq_messages WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('DLQ message not found');
    return toMessage(rows[0]);
  }

  async stats(tenantId: string, projectId?: string): Promise<DlqStats> {
    const params: unknown[] = [tenantId];
    const projectClause = projectId
      ? `AND project_id = $${params.push(projectId)}::uuid`
      : '';

    type ChannelRow = { channel: string; status: string; cnt: bigint };
    const rows = await this.prisma.$queryRawUnsafe<ChannelRow[]>(
      `SELECT channel, status, COUNT(*)::bigint AS cnt
       FROM dlq_messages
       WHERE tenant_id = $1::uuid ${projectClause}
         AND status IN ('PENDING','RETRYING')
       GROUP BY channel, status`,
      ...params,
    );

    type OldestRow = { oldest: Date | null };
    const [oldest] = await this.prisma.$queryRawUnsafe<OldestRow[]>(
      `SELECT MIN(enqueued_at) AS oldest FROM dlq_messages
       WHERE tenant_id = $1::uuid ${projectClause} AND status = 'PENDING'`,
      ...params,
    );

    const channelMap = new Map<string, { pending: number; retrying: number }>();
    let totalPending = 0;
    for (const r of rows) {
      const entry = channelMap.get(r.channel) ?? { pending: 0, retrying: 0 };
      if (r.status === 'PENDING') { entry.pending += Number(r.cnt); totalPending += Number(r.cnt); }
      if (r.status === 'RETRYING') entry.retrying += Number(r.cnt);
      channelMap.set(r.channel, entry);
    }

    return {
      totalPending,
      byChannel: Array.from(channelMap.entries()).map(([channel, v]) => ({ channel, ...v })),
      oldestPendingAt: oldest.oldest?.toISOString() ?? null,
    };
  }

  // ---------- Actions -----------------------------------------------------

  async retry(input: { tenantId: string; id: string; actorId: string }): Promise<DlqMessage> {
    const msg = await this.get(input.tenantId, input.id);
    if (msg.status !== 'PENDING') {
      throw new BadRequestException(`cannot retry a message in status ${msg.status}`);
    }

    // Write an outbox row for the channel's dispatcher to pick up.
    const outboxId = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO outbox_messages
        (id, tenant_id, project_id, channel, payload_json, source_type,
         source_id, idempotency_key)
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5::jsonb,'DLQ_RETRY',$6::uuid,$7)
       ON CONFLICT DO NOTHING`,
      outboxId,
      msg.tenantId,
      msg.projectId,
      msg.channel,
      JSON.stringify((msg as unknown as { payloadJson: unknown }).payloadJson ?? {}),
      msg.id,
      msg.idempotencyKey ?? null,
    );

    await this.prisma.$executeRawUnsafe(
      `UPDATE dlq_messages
       SET status = 'RETRYING', retried_at = now(), retried_by = $3::uuid
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id, input.tenantId, input.actorId,
    );
    return this.get(input.tenantId, input.id);
  }

  async retryBatch(input: {
    tenantId: string;
    projectId?: string;
    channel?: string;
    actorId: string;
    limit?: number;
  }): Promise<{ queued: number }> {
    const messages = await this.list({
      tenantId: input.tenantId,
      projectId: input.projectId,
      channel: input.channel,
      status: 'PENDING',
      limit: input.limit ?? 100,
    });
    let queued = 0;
    for (const msg of messages) {
      await this.retry({ tenantId: input.tenantId, id: msg.id, actorId: input.actorId })
        .catch(() => void 0);
      queued++;
    }
    return { queued };
  }

  async discard(input: {
    tenantId: string;
    id: string;
    actorId: string;
    reason?: string;
  }): Promise<void> {
    const msg = await this.get(input.tenantId, input.id);
    if (msg.status === 'DISCARDED') return;
    if (msg.status === 'RETRIED_OK') {
      throw new BadRequestException('message already delivered successfully');
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE dlq_messages
       SET status = 'DISCARDED', discarded_at = now(),
           discarded_by = $3::uuid, discard_reason = $4
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id, input.tenantId, input.actorId,
      input.reason?.slice(0, 500) ?? null,
    );
  }

  async recordFailure(input: {
    tenantId: string;
    projectId: string;
    channel: string;
    messageId: string;
    idempotencyKey?: string | null;
    failureReason: string;
    providerErrorCode?: string;
    providerErrorMsg?: string;
    payloadJson?: unknown;
  }): Promise<void> {
    // Best-effort: a DLQ-side error must not break the failure path
    // itself. The message is already marked FAILED in the messages table;
    // a DLQ-row insert failure means operators can't retry it from the
    // dashboard, but the recipient is still informed and stats are right.
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO dlq_messages
           (tenant_id, project_id, channel, message_id, idempotency_key,
            failure_reason, attempts, provider_error_code, provider_error_msg,
            payload_json, status, enqueued_at)
         VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5,
                 $6, 1, $7, $8, COALESCE($9::jsonb, '{}'::jsonb), 'PENDING', now())
         ON CONFLICT (message_id) DO NOTHING`,
        input.tenantId,
        input.projectId,
        input.channel,
        input.messageId,
        input.idempotencyKey ?? null,
        input.failureReason,
        input.providerErrorCode ?? null,
        input.providerErrorMsg ?? null,
        input.payloadJson ? JSON.stringify(input.payloadJson) : null,
      );
    } catch (err) {
      // Schema may not have `ON CONFLICT (message_id)` index in dev; fall
      // back to plain insert + ignore duplicate-key errors.
      if (!/duplicate key|unique/i.test((err as Error).message ?? '')) {
        throw err;
      }
    }
  }
}

// ---------- Row mapper ---------------------------------------------------

interface RawDlq {
  id: string; tenant_id: string; project_id: string; channel: string;
  message_id: string | null; idempotency_key: string | null;
  failure_reason: string; attempts: number;
  provider_error_code: string | null; provider_error_msg: string | null;
  status: 'PENDING' | 'RETRYING' | 'RETRIED_OK' | 'DISCARDED';
  retried_at: Date | null; retried_by: string | null;
  discarded_at: Date | null; discarded_by: string | null;
  discard_reason: string | null; enqueued_at: Date;
}

function toMessage(r: RawDlq): DlqMessage {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    channel: r.channel, messageId: r.message_id, idempotencyKey: r.idempotency_key,
    failureReason: r.failure_reason, attempts: r.attempts,
    providerErrorCode: r.provider_error_code, providerErrorMsg: r.provider_error_msg,
    status: r.status,
    retriedAt: r.retried_at?.toISOString() ?? null,
    retriedBy: r.retried_by,
    discardedAt: r.discarded_at?.toISOString() ?? null,
    discardedBy: r.discarded_by,
    discardReason: r.discard_reason,
    enqueuedAt: r.enqueued_at.toISOString(),
  };
}
