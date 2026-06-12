import { BadRequestException, Injectable } from '@nestjs/common';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

export interface CreateWebhookInput {
  tenantId: string;
  projectId: string;
  name: string;
  url: string;
  topics: string[];
  format?: 'JSON' | 'CLOUDEVENTS';
  headers?: Record<string, string>;
}

interface WebhookRow {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  url: string;
  topics: string[];
  signing_secret: string;
  format: string;
  headers_json: unknown;
  enabled: boolean;
  consecutive_fails: number;
  circuit_open_until: Date | null;
  last_delivery_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  topic: string;
  status: string;
  attempts: number;
  last_status_code: number | null;
  last_response_ms: number | null;
  next_attempt_at: Date | null;
  succeeded_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class WebhookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  @Audit('webhook.create', { resourceType: 'Webhook' })
  async create(input: CreateWebhookInput) {
    const signingSecret = `whsec_${randomBytes(32).toString('base64url')}`;
    const [row] = await this.prisma.$queryRawUnsafe<WebhookRow[]>(
      `INSERT INTO webhooks
         (tenant_id, project_id, name, url, topics, signing_secret, format, headers_json)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5::text[],$6,$7::"WebhookFormat",$8::jsonb)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.name,
      input.url,
      input.topics,
      signingSecret,
      input.format ?? 'JSON',
      input.headers ? JSON.stringify(input.headers) : null,
    );
    return { ...row, signingSecret: row.signing_secret };
  }

  list(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<
      Pick<WebhookRow, 'id' | 'name' | 'url' | 'topics' | 'format' | 'enabled'
        | 'consecutive_fails' | 'circuit_open_until' | 'last_delivery_at' | 'created_at'>[]
    >(
      `SELECT id, name, url, topics, format, enabled,
              consecutive_fails, circuit_open_until, last_delivery_at, created_at
       FROM webhooks
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
  }

  @Audit('webhook.rotate_secret', { resourceType: 'Webhook' })
  async rotateSecret(tenantId: string, projectId: string, id: string) {
    const signingSecret = `whsec_${randomBytes(32).toString('base64url')}`;
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string; signing_secret: string }[]>(
      `UPDATE webhooks SET signing_secret = $4, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       RETURNING id, signing_secret`,
      id,
      tenantId,
      projectId,
      signingSecret,
    );
    if (!row) throw new BadRequestException('webhook not found');
    return { ...row, signingSecret: row.signing_secret };
  }

  @Audit('webhook.update', { resourceType: 'Webhook' })
  async update(
    tenantId: string,
    projectId: string,
    id: string,
    patch: { url?: string; topics?: string[]; enabled?: boolean; headers?: Record<string, string> },
  ) {
    // PRE_EDIT snapshot — "we accidentally pointed the webhook at the
    // wrong endpoint" rollback insurance. Best-effort.
    const [current] = await this.prisma.$queryRawUnsafe<WebhookRow[]>(
      `SELECT * FROM webhooks WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      id, tenantId, projectId,
    );
    if (current) {
      await this.snapshots
        .snapshot({
          tenantId,
          projectId,
          resourceType: 'WEBHOOK',
          resourceId: id,
          snapshot: current as unknown as Record<string, unknown>,
          reason: 'PRE_EDIT',
          notes: 'before webhook update',
        })
        .catch(() => undefined);
    }
    const [row] = await this.prisma.$queryRawUnsafe<WebhookRow[]>(
      `UPDATE webhooks
       SET url          = COALESCE($4, url),
           topics       = COALESCE($5::text[], topics),
           enabled      = COALESCE($6::boolean, enabled),
           headers_json = COALESCE($7::jsonb, headers_json),
           updated_at   = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       RETURNING *`,
      id,
      tenantId,
      projectId,
      patch.url ?? null,
      patch.topics ?? null,
      patch.enabled ?? null,
      patch.headers ? JSON.stringify(patch.headers) : null,
    );
    if (!row) throw new BadRequestException('webhook not found');
    return row;
  }

  @Audit('webhook.delete', { resourceType: 'Webhook' })
  async delete(tenantId: string, projectId: string, id: string) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `DELETE FROM webhooks
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid
       RETURNING id`,
      id,
      tenantId,
      projectId,
    );
    if (!row) throw new BadRequestException('webhook not found');
  }

  async listDeliveries(tenantId: string, projectId: string, webhookId: string, limit = 50) {
    const [webhook] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM webhooks WHERE id = $1::uuid AND tenant_id = $2::uuid AND project_id = $3::uuid`,
      webhookId,
      tenantId,
      projectId,
    );
    if (!webhook) throw new BadRequestException('webhook not found');
    return this.prisma.$queryRawUnsafe<DeliveryRow[]>(
      `SELECT id, topic, status, attempts, last_status_code, last_response_ms,
              next_attempt_at, succeeded_at, created_at, updated_at
       FROM webhook_deliveries
       WHERE webhook_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT $2`,
      webhookId,
      Math.min(limit, 200),
    );
  }

  @Audit('webhook.replay', { resourceType: 'WebhookDelivery' })
  async replayDelivery(tenantId: string, projectId: string, deliveryId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<DeliveryRow[]>(
      `UPDATE webhook_deliveries wd
       SET status          = 'PENDING',
           attempts        = 0,
           next_attempt_at = now(),
           last_response_body = NULL,
           updated_at      = now()
       FROM webhooks w
       WHERE wd.id = $1::uuid
         AND wd.webhook_id = w.id
         AND w.tenant_id   = $2::uuid
         AND w.project_id  = $3::uuid
       RETURNING wd.*`,
      deliveryId,
      tenantId,
      projectId,
    );
    if (!row) throw new BadRequestException('delivery not found');
    return row;
  }
}
