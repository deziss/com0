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
         (webhook_id, topic, payload_json)
       VALUES ($1::uuid,$2,$3::jsonb) RETURNING *`,
      webhookId, input.eventType, input.payloadBody,
    );
    return row;
  }

  // ── Claim / dispatch ──────────────────────────────────────────────────────

  async claimPending(limit = 50) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE webhook_deliveries
          SET status = 'IN_FLIGHT', updated_at = now()
        WHERE id IN (
          SELECT id FROM webhook_deliveries
           WHERE status IN ('PENDING','FAILED')
             AND (next_attempt_at IS NULL OR next_attempt_at <= now())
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
      `SELECT attempts FROM webhook_deliveries WHERE id = $1`, deliveryId,
    );
    if (!delivery) throw new NotFoundException('Delivery not found');

    const succeeded = input.responseStatus && input.responseStatus >= 200 && input.responseStatus < 300;
    const nextAttempt = delivery.attempts + 1;
    const exhausted = nextAttempt > MAX_ATTEMPTS;

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO webhook_delivery_attempts
         (delivery_id, attempt_num, endpoint_url, request_headers,
          response_status, response_headers, response_body, duration_ms, error_msg)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8,$9)`,
      deliveryId, delivery.attempts, input.endpointUrl,
      JSON.stringify(input.requestHeaders ?? {}),
      input.responseStatus ?? null,
      JSON.stringify(input.responseHeaders ?? {}),
      input.responseBody ?? null, input.durationMs ?? null, input.errorMsg ?? null,
    );

    if (succeeded) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'SUCCESS', succeeded_at = now(),
                last_status_code = $2, last_response_ms = $3
          WHERE id = $1`,
        deliveryId, input.responseStatus, input.durationMs ?? null,
      );
    } else if (exhausted) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'DEAD_LETTER', last_response_body = $2, last_status_code = $3
          WHERE id = $1`,
        deliveryId, input.errorMsg ?? 'Max attempts reached', input.responseStatus ?? null,
      );
    } else {
      const delayMs = Math.min(BACKOFF_BASE_MS * Math.pow(2, delivery.attempts - 1), 3_600_000);
      const jitterMs = Math.floor(Math.random() * 1_000);
      const nextRetryAt = new Date(Date.now() + delayMs + jitterMs);
      await this.prisma.$executeRawUnsafe(
        `UPDATE webhook_deliveries
            SET status = 'FAILED', attempts = $2, next_attempt_at = $3,
                last_response_body = $4, last_status_code = $5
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
      `SELECT id, topic as event_type, status, attempts as attempt_num, last_status_code as response_status,
              last_response_ms as duration_ms, next_attempt_at as next_retry_at, succeeded_at as delivered_at, created_at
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
      `UPDATE webhook_deliveries SET status = 'DEAD_LETTER' WHERE id = $1`, id,
    );
  }

  async requeueFailed(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE webhook_deliveries
          SET status = 'PENDING', next_attempt_at = now(), last_response_body = NULL
        WHERE id = $1 AND status IN ('FAILED','DEAD_LETTER')`,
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
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6) RETURNING *`,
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
          SET status = 'PENDING', next_attempt_at = now(), attempts = 0
        WHERE webhook_id = $1
          AND created_at BETWEEN $2 AND $3
          AND ($4::text[] = '{}' OR topic = ANY($4::text[]))
          AND status IN ('SUCCESS','DEAD_LETTER','FAILED')`,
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
         COUNT(*) FILTER (WHERE status = 'SUCCESS')    AS delivered,
         COUNT(*) FILTER (WHERE status = 'FAILED')     AS failed,
         COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')AS exhausted,
         COUNT(*)                                      AS total,
         AVG(last_response_ms) FILTER (WHERE status = 'SUCCESS') AS avg_duration_ms,
         ROUND(COUNT(*) FILTER (WHERE status = 'SUCCESS')::numeric / NULLIF(COUNT(*),0) * 100, 2)
           AS success_rate_pct
         FROM webhook_deliveries
        WHERE webhook_id = $1 AND created_at BETWEEN $2 AND $3`,
      webhookId, from, to,
    );
    return row;
  }
}
