import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

interface EntryRow {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  identifier: string;
  reason: string;
  metadata_json: Record<string, unknown> | null;
  created_at: Date;
  expires_at: Date | null;
}

interface ImportRow {
  id: string;
  tenant_id: string;
  project_id: string;
  channel: string;
  reason: string;
  s3_key: string;
  row_count: number | null;
  suppressed_count: number;
  skipped_count: number;
  status: string;
  error_message: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
}

@Injectable()
export class SuppressionService {
  constructor(private readonly prisma: PrismaService) {}

  @Audit('suppression.add', { resourceType: 'SuppressionEntry' })
  async add(
    tenantId: string,
    projectId: string,
    dto: {
      channel: string;
      identifier: string;
      reason: string;
      note?: string;
      source?: string;
      expiresAt?: Date;
    },
  ) {
    const metadata = JSON.stringify({ note: dto.note ?? null, source: dto.source ?? 'api' });
    const [row] = await this.prisma.$queryRawUnsafe<EntryRow[]>(
      `INSERT INTO suppression_entries
         (tenant_id, project_id, channel, identifier, reason, metadata_json, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
       ON CONFLICT (project_id, channel, identifier)
       DO UPDATE SET
         reason       = EXCLUDED.reason,
         metadata_json = EXCLUDED.metadata_json,
         expires_at   = EXCLUDED.expires_at,
         created_at   = now()
       RETURNING *`,
      tenantId,
      projectId,
      dto.channel,
      dto.identifier,
      dto.reason,
      metadata,
      dto.expiresAt ?? null,
    );
    return row;
  }

  @Audit('suppression.remove', { resourceType: 'SuppressionEntry' })
  async remove(
    tenantId: string,
    projectId: string,
    channel: string,
    identifier: string,
    removedBy = 'api',
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `DELETE FROM suppression_entries
       WHERE tenant_id  = $1
         AND project_id = $2
         AND channel    = $3
         AND lower(identifier) = lower($4)
       RETURNING id`,
      tenantId,
      projectId,
      channel,
      identifier,
      removedBy,
    );
    if (!row) throw new BadRequestException('suppression entry not found');
    return { id: row.id };
  }

  async isSuppressed(
    tenantId: string,
    projectId: string,
    channel: string,
    identifier: string,
  ): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<{ exists: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1 FROM suppression_entries
         WHERE tenant_id  = $1
           AND project_id = $2
           AND channel    = $3
           AND lower(identifier) = lower($4)
           AND (expires_at IS NULL OR expires_at > now())
       ) AS exists`,
      tenantId,
      projectId,
      channel,
      identifier,
    );
    return row?.exists ?? false;
  }

  async isSuppressedBatch(
    tenantId: string,
    projectId: string,
    channel: string,
    identifiers: string[],
  ): Promise<Record<string, boolean>> {
    if (!identifiers.length) return {};
    const placeholders = identifiers.map((_, i) => `lower($${i + 4})`).join(',');
    const query = `SELECT lower(identifier) AS identifier
       FROM   suppression_entries
       WHERE  tenant_id  = $1
         AND  project_id = $2
         AND  channel    = $3
         AND  lower(identifier) IN (${placeholders})
         AND  (expires_at IS NULL OR expires_at > now())`;
    const rows = await this.prisma.$queryRawUnsafe<{ identifier: string }[]>(
      query,
      tenantId,
      projectId,
      channel,
      ...identifiers,
    );
    const suppressed = new Set(rows.map((r) => r.identifier));
    return Object.fromEntries(
      identifiers.map((id) => [id, suppressed.has(id.toLowerCase())]),
    );
  }

  list(
    tenantId: string,
    projectId: string,
    opts: { channel?: string; limit?: number; cursor?: string } = {},
  ) {
    const limit = Math.min(opts.limit ?? 100, 500);
    const conditions: string[] = [
      'tenant_id = $1',
      'project_id = $2',
    ];
    const params: unknown[] = [tenantId, projectId];

    if (opts.channel) {
      params.push(opts.channel);
      conditions.push(`channel = $${params.length}`);
    }
    if (opts.cursor) {
      params.push(opts.cursor);
      conditions.push(
        `created_at < (SELECT created_at FROM suppression_entries WHERE id = $${params.length}::uuid)`,
      );
    }
    params.push(limit);
    const query = `SELECT * FROM suppression_entries
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${params.length}`;
    return this.prisma.$queryRawUnsafe<EntryRow[]>(
      query,
      ...params,
    );
  }

  async stats(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; reason: string; total: bigint }>
    >(
      `SELECT channel, reason, COUNT(*)::bigint AS total
       FROM   suppression_entries
       WHERE  tenant_id = $1 AND project_id = $2
       GROUP  BY channel, reason
       ORDER  BY channel, reason`,
      tenantId,
      projectId,
    );
  }

  @Audit('suppression.bulk_import.create', { resourceType: 'SuppressionBulkImport' })
  async createBulkImport(
    tenantId: string,
    projectId: string,
    dto: { channel: string; reason: string; s3Key: string; rowCount?: number },
  ) {
    const [row] = await this.prisma.$queryRawUnsafe<ImportRow[]>(
      `INSERT INTO suppression_bulk_imports
         (tenant_id, project_id, channel, reason, s3_key, row_count)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING *`,
      tenantId,
      projectId,
      dto.channel,
      dto.reason,
      dto.s3Key,
      dto.rowCount ?? null,
    );
    return row;
  }

  claimBulkImport() {
    return this.prisma.$queryRawUnsafe<ImportRow[]>(
      `UPDATE suppression_bulk_imports
       SET status = 'PROCESSING', started_at = now()
       WHERE id = (
         SELECT id FROM suppression_bulk_imports
         WHERE status = 'PENDING'
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
    );
  }

  async completeBulkImport(
    id: string,
    counts: { suppressedCount: number; skippedCount: number; rowCount?: number },
  ) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE suppression_bulk_imports
       SET status           = 'DONE',
           suppressed_count = $2,
           skipped_count    = $3,
           row_count        = COALESCE($4, row_count),
           completed_at     = now()
       WHERE id = $1`,
      id,
      counts.suppressedCount,
      counts.skippedCount,
      counts.rowCount ?? null,
    );
  }

  async failBulkImport(id: string, errorMessage: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE suppression_bulk_imports
       SET status = 'FAILED', error_message = $2, completed_at = now()
       WHERE id = $1`,
      id,
      errorMessage,
    );
  }

  async sweepExpiredEntries(limit = 500) {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `DELETE FROM suppression_entries
       WHERE id IN (
         SELECT id FROM suppression_entries
         WHERE expires_at IS NOT NULL AND expires_at <= now()
         LIMIT $1
       )
       RETURNING id`,
      limit,
    );
    return rows.length;
  }
}
