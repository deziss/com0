import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type DlqEntryStatus = 'PENDING_REVIEW' | 'RETRIED' | 'DISCARDED' | 'AUTO_DISCARDED';

interface CreatePolicyInput {
  tenantId: string;
  projectId?: string;
  channel?: string;
  name: string;
  maxAttempts?: number;
  initialDelayMs?: number;
  backoffMultiplier?: number;
  maxDelayMs?: number;
  jitterPct?: number;
  retryableCodes?: string[];
  dlqTtlSeconds?: number;
}

interface EnterDlqInput {
  tenantId: string;
  projectId?: string;
  messageId: string;
  channel: string;
  provider?: string;
  lastErrorCode?: string;
  lastErrorMsg?: string;
  canonicalCode?: string;
  attempts: number;
  payloadSnapshot?: Record<string, unknown>;
  dlqTtlSeconds?: number;
}

interface LogAttemptInput {
  messageId: string;
  attemptNum: number;
  provider?: string;
  outcome: 'SUCCESS' | 'FAILED' | 'SKIPPED';
  errorCode?: string;
  errorMessage?: string;
  durationMs?: number;
}

interface Row { [key: string]: unknown }

@Injectable()
export class MessageRetryService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Policies -----------------------------------------------------

  listPolicies(tenantId: string, channel?: string) {
    if (channel) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM message_retry_policies
         WHERE tenant_id = $1 AND channel = $2 AND enabled = TRUE
         ORDER BY project_id NULLS FIRST, created_at`,
        tenantId, channel,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM message_retry_policies WHERE tenant_id = $1
       ORDER BY channel NULLS FIRST, project_id NULLS FIRST`,
      tenantId,
    );
  }

  async createPolicy(input: CreatePolicyInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO message_retry_policies
         (tenant_id, project_id, channel, name, max_attempts,
          initial_delay_ms, backoff_multiplier, max_delay_ms,
          jitter_pct, retryable_codes, dlq_ttl_seconds)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      input.tenantId,
      input.projectId ?? null,
      input.channel ?? null,
      input.name,
      input.maxAttempts ?? 3,
      input.initialDelayMs ?? 60000,
      input.backoffMultiplier ?? 2.0,
      input.maxDelayMs ?? 3600000,
      input.jitterPct ?? 20,
      input.retryableCodes ?? null,
      input.dlqTtlSeconds ?? 604800,
    );
    return rows[0];
  }

  async deletePolicy(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `DELETE FROM message_retry_policies WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Policy not found');
  }

  // ---------- Next-retry delay computation (called by dispatchers) ---------

  async computeNextDelay(tenantId: string, channel: string, attemptNum: number): Promise<{
    shouldRetry: boolean;
    delayMs: number;
    maxAttempts: number;
  }> {
    const policies = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM message_retry_policies
       WHERE tenant_id = $1
         AND enabled = TRUE
         AND (channel IS NULL OR channel = $2)
       ORDER BY channel NULLS LAST, project_id NULLS LAST
       LIMIT 1`,
      tenantId, channel,
    );

    const policy = policies[0] ?? {
      max_attempts: 3,
      initial_delay_ms: 60000,
      backoff_multiplier: 2.0,
      max_delay_ms: 3600000,
      jitter_pct: 20,
    };

    const maxAttempts = policy['max_attempts'] as number;
    if (attemptNum >= maxAttempts) {
      return { shouldRetry: false, delayMs: 0, maxAttempts };
    }

    const base = policy['initial_delay_ms'] as number;
    const multiplier = policy['backoff_multiplier'] as number;
    const maxDelay = policy['max_delay_ms'] as number;
    const jitterPct = policy['jitter_pct'] as number;

    let delay = Math.min(base * Math.pow(multiplier, attemptNum - 1), maxDelay);
    const jitter = delay * (jitterPct / 100) * (Math.random() * 2 - 1);
    delay = Math.max(0, delay + jitter);

    return { shouldRetry: true, delayMs: Math.round(delay), maxAttempts };
  }

  // ---------- DLQ entries --------------------------------------------------

  listDlq(tenantId: string, status?: DlqEntryStatus, channel?: string, limit = 50) {
    const wheres = [`tenant_id = $1`];
    const params: unknown[] = [tenantId];
    let i = 2;
    if (status) { wheres.push(`status = $${i++}`); params.push(status); }
    if (channel) { wheres.push(`channel = $${i++}`); params.push(channel); }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM message_dlq_entries
       WHERE ${wheres.join(' AND ')}
       ORDER BY entered_dlq_at DESC LIMIT $${i}`,
      ...params, limit,
    );
  }

  async getDlqEntry(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM message_dlq_entries WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('DLQ entry not found');
    return rows[0];
  }

  async enterDlq(input: EnterDlqInput) {
    const expiresAt = input.dlqTtlSeconds
      ? `now() + interval '${input.dlqTtlSeconds} seconds'`
      : null;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO message_dlq_entries
         (tenant_id, project_id, message_id, channel, provider,
          last_error_code, last_error_msg, canonical_code, attempts,
          payload_snapshot, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,${expiresAt ? `now() + interval '${input.dlqTtlSeconds} seconds'` : 'NULL'})
       ON CONFLICT DO NOTHING
       RETURNING *`,
      input.tenantId,
      input.projectId ?? null,
      input.messageId,
      input.channel,
      input.provider ?? null,
      input.lastErrorCode ?? null,
      input.lastErrorMsg ?? null,
      input.canonicalCode ?? null,
      input.attempts,
      JSON.stringify(input.payloadSnapshot ?? {}),
    );
    return rows[0];
  }

  async retryDlqEntry(id: string, tenantId: string, resolvedBy: string) {
    const entry = await this.getDlqEntry(id, tenantId);
    if (entry['status'] !== 'PENDING_REVIEW') {
      throw new BadRequestException('Entry is not in PENDING_REVIEW status');
    }
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE message_dlq_entries
       SET status = 'RETRIED', resolved_at = now(), resolved_by = $2
       WHERE id = $1 RETURNING *`,
      id, resolvedBy,
    );
    return { entry: rows[0], payload: entry['payload_snapshot'] };
  }

  async discardDlqEntry(id: string, tenantId: string, resolvedBy: string, note?: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE message_dlq_entries
       SET status = 'DISCARDED', resolved_at = now(),
           resolved_by = $2, resolve_note = $3
       WHERE id = $1 AND tenant_id = $4 AND status = 'PENDING_REVIEW'
       RETURNING *`,
      id, resolvedBy, note ?? null, tenantId,
    );
    if (!rows.length) throw new BadRequestException('Entry not found or already resolved');
    return rows[0];
  }

  // ---------- Attempt log --------------------------------------------------

  async logAttempt(input: LogAttemptInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO message_retry_attempts
         (message_id, attempt_num, provider, outcome,
          error_code, error_message, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      input.messageId,
      input.attemptNum,
      input.provider ?? null,
      input.outcome,
      input.errorCode ?? null,
      input.errorMessage ?? null,
      input.durationMs ?? null,
    );
    return rows[0];
  }

  listAttempts(messageId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM message_retry_attempts WHERE message_id = $1 ORDER BY attempt_num`,
      messageId,
    );
  }

  // ---------- Auto-discard sweep (cron-callable) ---------------------------

  sweepExpiredDlq() {
    return this.prisma.$executeRawUnsafe(
      `UPDATE message_dlq_entries
       SET status = 'AUTO_DISCARDED', resolved_at = now()
       WHERE status = 'PENDING_REVIEW'
         AND expires_at IS NOT NULL
         AND expires_at < now()`,
    );
  }
}
