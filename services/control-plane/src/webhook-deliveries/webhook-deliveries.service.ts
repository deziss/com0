import { Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

const MAX_ATTEMPTS = 10;
const BACKOFF_BASE_MS = 1_000;

@Injectable()
export class WebhookDeliveriesService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Create ────────────────────────────────────────────────────────────────

  async create(webhookId: string, projectId: string, tenantId: string, input: {
    eventType: string; payloadBody: string;
  }) {
    const payloadHash = crypto.createHash('sha256').update(input.payloadBody).digest('hex');
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO webhook_deliveries
         (webhook_id, project_id, tenant_id, event_type, payload_hash)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      webhookId, projectId, tenantId, input.eventType, payloadHash,
    );
    return row;
  }

  // ── Claim / dispatch ──────────────────────────────────────────────────────

  async claimPending(limit = 50) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE webhook_deliveries
          SET status = 'SENDING', updated_at = now()
        WHERE id IN (
          SELECT id FROM webhook_deliveries
           WHERE status IN ('PENDING','FAILED')
             AND (next_retry_at IS NULL OR next_retry_at <= now())
           ORDER BY created_at
           LIMIT $1 FOR UPDATE SKIP LOCKED
        ) RETURNING *`,
      limit,
    );
  }

  async recordAttempt(deliveryId: string, input: {
    endpointUrl: string; requestHeaders?: Record<string, any>;
    responseStatus?: number; responseHeaders?: Record<string, any>;
    responseBody?: string; durationMs?: number; errorMsg?: string;
  }) {
    const [delivery] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT attempt_num FROM webhook_deliveries WHERE id = $1`, deliveryId,
    );
    if (!delivery) throw new NotFoundException('Delivery not found');

    const succeeded = input.responseStatus && input.responseStatus >= 200 && input.responseStatus < 300;
    const nextAttempt = delivery.attempt_num + 1;
    const exhausted = nextAttempt > MAX_ATTEMPTS;

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_delivery_attempts
         (delivery_id, attempt_num, endpoint_url, request_headers,
          response_status, response_headers, response_body, duration_ms, error_msg)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8,$9)`,
      deliveryId, delivery.attempt_num, input.endpointUrl,
      JSON.stringify(input.requestHeaders ?? {}),
      input.responseStatus ?? null,
      JSON.stringify(input.responseHeaders ?? {}),
      input.responseBody ?? null, input.durationMs ?? null, input.errorMsg ?? null,
    );

    if (succeeded) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'DELIVERED', delivered_at = now(),
                response_status = $2, duration_ms = $3
          WHERE id = $1`,
        deliveryId, input.responseStatus, input.durationMs ?? null,
      );
    } else if (exhausted) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'EXHAUSTED', error_msg = $2, response_status = $3
          WHERE id = $1`,
        deliveryId, input.errorMsg ?? 'Max attempts reached', input.responseStatus ?? null,
      );
    } else {
      const delayMs = Math.min(BACKOFF_BASE_MS * Math.pow(2, delivery.attempt_num - 1), 3_600_000);
      const jitterMs = Math.floor(Math.random() * 1_000);
      const nextRetryAt = new Date(Date.now() + delayMs + jitterMs);
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'FAILED', attempt_num = $2, next_retry_at = $3,
                error_msg = $4, response_status = $5
          WHERE id = $1`,
        deliveryId, nextAttempt, nextRetryAt,
        input.errorMsg ?? null, input.responseStatus ?? null,
      );
    }
    return { succeeded, exhausted };
  }

  // ── Query ─────────────────────────────────────────────────────────────────

  async listDeliveries(webhookId: string, opts: {
    status?: string; limit?: number; offset?: number;
  } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, event_type, status, attempt_num, response_status,
              duration_ms, next_retry_at, delivered_at, created_at
         FROM webhook_deliveries
        WHERE webhook_id = $1
          AND ($2::text IS NULL OR status = $2)
        ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      webhookId, opts.status ?? null, opts.limit ?? 50, opts.offset ?? 0,
    );
  }

  async getDelivery(id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM webhook_deliveries WHERE id = $1`, id,
    );
    if (!row) throw new NotFoundException('Delivery not found');
    const attempts = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT attempt_num, endpoint_url, response_status, duration_ms, error_msg, attempted_at
         FROM webhook_delivery_attempts WHERE delivery_id = $1 ORDER BY attempt_num`,
      id,
    );
    return { ...row, attempts };
  }

  async discard(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_deliveries SET status = 'DISCARDED' WHERE id = $1`, id,
    );
  }

  async requeueFailed(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_deliveries
          SET status = 'PENDING', next_retry_at = now(), error_msg = NULL
        WHERE id = $1 AND status IN ('FAILED','EXHAUSTED','DISCARDED')`,
      id,
    );
  }

  // ── Replay requests ───────────────────────────────────────────────────────

  async createReplayRequest(webhookId: string, projectId: string, requestedBy: string, input: {
    fromTime: Date; toTime: Date; eventTypes?: string[];
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO webhook_replay_requests
         (webhook_id, project_id, requested_by, from_time, to_time, event_types)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      webhookId, projectId, requestedBy, input.fromTime, input.toTime,
      input.eventTypes ?? [],
    );
    return row;
  }

  async processReplay(replayId: string) {
    const [req] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM webhook_replay_requests WHERE id = $1`, replayId,
    );
    if (!req) throw new NotFoundException('Replay request not found');

    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_replay_requests SET status = 'RUNNING', started_at = now() WHERE id = $1`, replayId,
    );
    // Re-queue matching deliveries
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_deliveries
          SET status = 'PENDING', next_retry_at = now(), attempt_num = 1
        WHERE webhook_id = $1
          AND created_at BETWEEN $2 AND $3
          AND ($4::text[] = '{}' OR event_type = ANY($4::text[]))
          AND status IN ('DELIVERED','EXHAUSTED','FAILED')`,
      req.webhook_id, req.from_time, req.to_time, req.event_types,
    );
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_replay_requests
          SET status = 'COMPLETED', total_queued = $2, completed_at = now()
        WHERE id = $1`,
      replayId, result,
    );
    return { queued: result };
  }

  // ── Delivery stats ─────────────────────────────────────────────────────────

  async deliveryStats(webhookId: string, from: Date, to: Date) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'DELIVERED')  AS delivered,
         COUNT(*) FILTER (WHERE status = 'FAILED')     AS failed,
         COUNT(*) FILTER (WHERE status = 'EXHAUSTED')  AS exhausted,
         COUNT(*)                                       AS total,
         AVG(duration_ms) FILTER (WHERE status = 'DELIVERED') AS avg_duration_ms,
         ROUND(COUNT(*) FILTER (WHERE status = 'DELIVERED')::numeric / NULLIF(COUNT(*),0) * 100, 2)
           AS success_rate_pct
         FROM webhook_deliveries
        WHERE webhook_id = $1 AND created_at BETWEEN $2 AND $3`,
      webhookId, from, to,
    );
    return row;
  }
}
