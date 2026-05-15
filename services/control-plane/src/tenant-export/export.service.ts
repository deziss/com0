// Tenant-wide data export.
//
// Customer requests a snapshot of everything we hold; a worker streams
// each table to NDJSON files inside a tar archive in S3. We deliver a
// signed URL with a 7-day TTL.
//
// The control-plane row is the source of truth for status; the actual
// dump happens in a separate worker (so an export of a 50M-row tenant
// doesn't hold an HTTP connection for 30 minutes). The plane here
// orchestrates: enqueue, list, download URL, expire.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type ExportScope = 'FULL' | 'PII_ONLY' | 'BILLING_ONLY' | 'AUDIT_ONLY';

export interface TenantExport {
  id: string;
  scope: ExportScope;
  projectScope: string | null;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';
  manifestJson: Record<string, number> | null;
  bytesTotal: number | null;
  sha256: string | null;
  s3Bucket: string | null;
  s3Key: string | null;
  expiresAt: string | null;
  errorMessage: string | null;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  // Signed download URL — present only when status=COMPLETED.
  downloadUrl: string | null;
}

const COLLECTIONS_BY_SCOPE: Record<ExportScope, string[]> = {
  FULL: [
    'projects',
    'tenant_members',
    'api_keys',
    'channels',
    'sender_identities',
    'message_templates',
    'template_versions',
    'contacts',
    'contact_lists',
    'messages',
    'message_events',
    'conversations',
    'conversation_notes',
    'webhooks',
    'audit_events',
    'subscriptions',
    'usage_records',
    'invoices',
    'agents',
    'agent_runs',
  ],
  PII_ONLY: ['contacts', 'messages', 'conversations'],
  BILLING_ONLY: ['subscriptions', 'usage_records', 'invoices'],
  AUDIT_ONLY: ['audit_events'],
};

const DOWNLOAD_URL_TTL_SECONDS = 60 * 15;          // 15 min — short enough that pasted URLs don't leak

@Injectable()
export class TenantExportService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Enqueue ---------------------------------------------------

  async enqueue(input: {
    tenantId: string;
    requestedBy: string;
    scope?: ExportScope;
    projectScope?: string | null;
  }): Promise<TenantExport> {
    // Cap concurrent exports per tenant — these are big.
    type Row = { count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count FROM tenant_exports
       WHERE tenant_id = $1::uuid AND status IN ('QUEUED','RUNNING')`,
      input.tenantId,
    );
    if (Number(rows[0]?.count ?? 0) >= 2) {
      throw new BadRequestException(
        'tenant already has 2 exports queued or running; wait for one to complete',
      );
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO tenant_exports (id, tenant_id, requested_by, project_scope, scope)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5)`,
      id,
      input.tenantId,
      input.requestedBy,
      input.projectScope ?? null,
      input.scope ?? 'FULL',
    );
    return this.get(input.tenantId, id);
  }

  // ---------- Worker hot path ------------------------------------------

  async claimNext(): Promise<{ id: string; tenantId: string; projectScope: string | null; scope: ExportScope; collections: string[] } | null> {
    type Row = {
      id: string;
      tenant_id: string;
      project_scope: string | null;
      scope: ExportScope;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH due AS (
         SELECT id FROM tenant_exports
         WHERE status = 'QUEUED'
         ORDER BY queued_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE tenant_exports SET status = 'RUNNING', started_at = now()
       FROM due
       WHERE tenant_exports.id = due.id
       RETURNING tenant_exports.id, tenant_exports.tenant_id,
                 tenant_exports.project_scope, tenant_exports.scope`,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      projectScope: row.project_scope,
      scope: row.scope,
      collections: COLLECTIONS_BY_SCOPE[row.scope],
    };
  }

  async markCompleted(input: {
    id: string;
    s3Bucket: string;
    s3Key: string;
    bytesTotal: number;
    sha256: string;
    manifest: Record<string, number>;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_exports
       SET status = 'COMPLETED',
           completed_at = now(),
           s3_bucket = $1,
           s3_key = $2,
           bytes_total = $3,
           sha256 = $4,
           manifest_json = $5::jsonb,
           expires_at = now() + interval '7 days'
       WHERE id = $6::uuid`,
      input.s3Bucket,
      input.s3Key,
      input.bytesTotal,
      input.sha256,
      JSON.stringify(input.manifest),
      input.id,
    );
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE tenant_exports
       SET status = 'FAILED', completed_at = now(), error_message = $1
       WHERE id = $2::uuid`,
      error.slice(0, 500),
      id,
    );
  }

  // Sweeper drops expired bundles + flips them to EXPIRED so customers
  // see the row but not a usable URL.
  async sweepExpired(): Promise<{ expired: number }> {
    const result = await this.prisma.$executeRawUnsafe<number>(
      `UPDATE tenant_exports SET status = 'EXPIRED'
       WHERE status = 'COMPLETED' AND expires_at <= now()`,
    );
    return { expired: typeof result === 'number' ? result : 0 };
  }

  // ---------- Reads ----------------------------------------------------

  async list(tenantId: string, limit = 50): Promise<TenantExport[]> {
    type Row = RawExport;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM tenant_exports
       WHERE tenant_id = $1::uuid
       ORDER BY queued_at DESC LIMIT $2`,
      tenantId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map((r) => this.toExport(r));
  }

  async get(tenantId: string, id: string): Promise<TenantExport> {
    const rows = await this.prisma.$queryRawUnsafe<RawExport[]>(
      `SELECT * FROM tenant_exports WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('tenant export not found');
    return this.toExport(rows[0]);
  }

  // ---------- Internals -------------------------------------------------

  private toExport(r: RawExport): TenantExport {
    const downloadUrl =
      r.status === 'COMPLETED' && r.s3_bucket && r.s3_key
        ? signedDownloadUrl(r.s3_bucket, r.s3_key, DOWNLOAD_URL_TTL_SECONDS)
        : null;
    return {
      id: r.id,
      scope: r.scope,
      projectScope: r.project_scope,
      status: r.status,
      manifestJson: r.manifest_json,
      bytesTotal: r.bytes_total != null ? Number(r.bytes_total) : null,
      sha256: r.sha256,
      s3Bucket: r.s3_bucket,
      s3Key: r.s3_key,
      expiresAt: r.expires_at?.toISOString() ?? null,
      errorMessage: r.error_message,
      queuedAt: r.queued_at.toISOString(),
      startedAt: r.started_at?.toISOString() ?? null,
      completedAt: r.completed_at?.toISOString() ?? null,
      downloadUrl,
    };
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawExport {
  id: string;
  tenant_id: string;
  requested_by: string;
  project_scope: string | null;
  scope: ExportScope;
  status: TenantExport['status'];
  manifest_json: Record<string, number> | null;
  s3_bucket: string | null;
  s3_key: string | null;
  bytes_total: bigint | number | null;
  sha256: string | null;
  expires_at: Date | null;
  error_message: string | null;
  queued_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
}

// Same shape as the attachments service — the production wiring
// delegates to the AWS SDK presigner; this stub keeps tests off it.
function signedDownloadUrl(bucket: string, key: string, ttlSeconds: number): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto
    .createHmac('sha256', process.env.S3_SIGNING_SECRET ?? 'dev-signing-secret')
    .update(`GET:${bucket}:${key}:${exp}`)
    .digest('hex')
    .slice(0, 32);
  const base = process.env.S3_PUBLIC_URL ?? 'https://media.com0.dev';
  return `${base}/${bucket}/${key}?expires=${exp}&sig=${sig}`;
}
