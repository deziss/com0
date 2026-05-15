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
  note: string | null;
  source: string | null;
  suppressed_at: Date;
  expires_at: Date | null;
  removed_at: Date | null;
  removed_by: string | null;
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
    const [row] = await this.prisma.$queryRawUnsafe<EntryRow[]>(
      `INSERT INTO suppression_entries
         (tenant_id, project_id, channel, identifier, reason, note, source, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, project_id, channel, lower(identifier))
         WHERE removed_at IS NULL
       DO UPDATE SET
         reason       = EXCLUDED.reason,
         note         = COALESCE(EXCLUDED.note, suppression_entries.note),
         source       = COALESCE(EXCLUDED.source, suppression_entries.source),
         expires_at   = EXCLUDED.expires_at,
         suppressed_at = now()
       RETURNING *`,
      tenantId,
      projectId,
      dto.channel,
      dto.identifier,
      dto.reason,
      dto.note ?? null,
      dto.source ?? 'api',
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
      `UPDATE suppression_entries
       SET removed_at = now(), removed_by = $5
       WHERE tenant_id  = $1
         AND project_id = $2
         AND channel    = $3
         AND lower(identifier) = lower($4)
         AND removed_at IS NULL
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
           AND removed_at IS NULL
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
    const rows = await this.prisma.$queryRawUnsafe<{ identifier: string }[]>(
      `SELECT lower(identifier) AS identifier
       FROM   suppression_entries
       WHERE  tenant_id  = $1
         AND  project_id = $2
         AND  channel    = $3
         AND  lower(identifier) IN (${placeholders})
         AND  removed_at IS NULL
         AND  (expires_at IS NULL OR expires_at > now())`,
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
      'removed_at IS NULL',
    ];
    const params: unknown[] = [tenantId, projectId];

    if (opts.channel) {
      params.push(opts.channel);
      conditions.push(`channel = $${params.length}`);
    }
    if (opts.cursor) {
      params.push(opts.cursor);
      conditions.push(
        `suppressed_at < (SELECT suppressed_at FROM suppression_entries WHERE id = $${params.length}::uuid)`,
      );
    }
    params.push(limit);
    return this.prisma.$queryRawUnsafe<EntryRow[]>(
      `SELECT * FROM suppression_entries
       WHERE ${conditions.join(' AND ')}
       ORDER BY suppressed_at DESC
       LIMIT $${params.length}`,
      ...params,
    );
  }

  async stats(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<
      Array<{ channel: string; reason: string; total: bigint }>
    >(
      `SELECT channel, reason, COUNT(*)::bigint AS total
       FROM   suppression_entries
       WHERE  tenant_id = $1 AND project_id = $2 AND removed_at IS NULL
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
      `UPDATE suppression_entries
       SET removed_at = now(), removed_by = 'expiry-sweep'
       WHERE id IN (
         SELECT id FROM suppression_entries
         WHERE expires_at IS NOT NULL AND expires_at <= now() AND removed_at IS NULL
         LIMIT $1
       )
       RETURNING id`,
      limit,
    );
    return rows.length;
  }
}
