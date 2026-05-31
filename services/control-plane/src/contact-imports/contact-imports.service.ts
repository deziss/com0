import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import { CsvMapperService } from '../csv-mapper/csv-mapper.service.js';

const MAX_ERROR_ROWS = 1_000;

@Injectable()
export class ContactImportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly csvMapper: CsvMapperService,
  ) {}

  // ── Upload token ──────────────────────────────────────────────────────────

  async createUploadToken(projectId: string, contentType = 'text/csv') {
    const fileKey = `imports/${projectId}/${Date.now()}-${Math.random().toString(36).slice(2)}.csv`;
    const expiresAt = new Date(Date.now() + 15 * 60_000); // 15 min
    const [token] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO contact_import_upload_tokens (project_id, file_key, content_type, expires_at)
       VALUES ($1,$2,$3,$4) RETURNING id, file_key, expires_at`,
      projectId, fileKey, contentType, expiresAt,
    );
    // Real impl: generate a presigned S3 PUT URL; stub returns key only
    return { tokenId: token.id, fileKey: token.file_key, expiresAt: token.expires_at, presignedUrl: null };
  }

  async consumeToken(tokenId: string, projectId: string): Promise<string> {
    const [token] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE contact_import_upload_tokens
          SET used = true
        WHERE id = $1 AND project_id = $2
          AND expires_at > now() AND used = false
        RETURNING file_key`,
      tokenId, projectId,
    );
    if (!token) throw new BadRequestException('Upload token expired or already used');
    return token.file_key;
  }

  // ── Jobs CRUD ─────────────────────────────────────────────────────────────

  async listJobs(projectId: string, opts: { limit?: number; offset?: number } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, name, source_type, status, row_count,
              rows_processed, rows_created, rows_updated, rows_skipped, rows_failed,
              started_at, completed_at, created_at
         FROM contact_import_jobs
        WHERE project_id = $1
        ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      projectId, opts.limit ?? 50, opts.offset ?? 0,
    );
  }

  async getJob(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM contact_import_jobs WHERE id = $1 AND project_id = $2`, id, projectId,
    );
    if (!row) throw new NotFoundException('Import job not found');
    return row;
  }

  @Audit('CONTACT_IMPORT_CREATE', { resourceType: 'CONTACT_IMPORT' })
  async createJob(projectId: string, tenantId: string, createdBy: string, input: {
    name: string; fileKey: string; fileSizeBytes?: number;
    columnMapping?: Record<string, string>; optionsJson?: Record<string, any>;
    sourceType?: string;
  }) {
    // Validate caller-supplied mapping through the canonical csv-mapper
    // rules so the worker doesn't waste compute parsing a CSV that maps
    // to fields that don't exist on the Contact model.
    if (input.columnMapping && Object.keys(input.columnMapping).length > 0) {
      this.csvMapper.validate('CONTACT', input.columnMapping);
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO contact_import_jobs
         (project_id, tenant_id, name, source_type, file_key, file_size_bytes,
          column_mapping, options_json, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) RETURNING *`,
      projectId, tenantId, input.name, input.sourceType ?? 'CSV',
      input.fileKey, input.fileSizeBytes ?? null,
      JSON.stringify(input.columnMapping ?? {}),
      JSON.stringify(input.optionsJson ?? {}),
      createdBy,
    );
    return row;
  }

  async cancelJob(id: string, projectId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE contact_import_jobs
          SET status = 'CANCELLED', updated_at = now()
        WHERE id = $1 AND project_id = $2 AND status IN ('PENDING','PARSING')
        RETURNING id, status`,
      id, projectId,
    );
    if (!row) throw new NotFoundException('Job not found or not cancellable');
    return row;
  }

  // ── Worker interface ──────────────────────────────────────────────────────

  async claimPendingJob() {
    const [job] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE contact_import_jobs
          SET status = 'PARSING', started_at = now(), updated_at = now()
        WHERE id = (
          SELECT id FROM contact_import_jobs WHERE status = 'PENDING'
          ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
        ) RETURNING *`,
    );
    return job ?? null;
  }

  async setRowCount(id: string, rowCount: number) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_import_jobs
          SET row_count = $2, status = 'RUNNING', updated_at = now()
        WHERE id = $1`, id, rowCount,
    );
  }

  async incrementCounters(id: string, delta: {
    processed?: number; created?: number; updated?: number;
    skipped?: number; failed?: number;
  }) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_import_jobs
          SET rows_processed = rows_processed + $2,
              rows_created   = rows_created   + $3,
              rows_updated   = rows_updated   + $4,
              rows_skipped   = rows_skipped   + $5,
              rows_failed    = rows_failed    + $6,
              updated_at     = now()
        WHERE id = $1`,
      id, delta.processed ?? 0, delta.created ?? 0, delta.updated ?? 0,
      delta.skipped ?? 0, delta.failed ?? 0,
    );
  }

  async logRowError(jobId: string, rowNum: number, rawData: Record<string, any>, errorMsg: string) {
    // Only persist first MAX_ERROR_ROWS errors
    const [count] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT COUNT(*)::int AS n FROM contact_import_errors WHERE job_id = $1`, jobId,
    );
    if ((count?.n ?? 0) >= MAX_ERROR_ROWS) return;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO contact_import_errors (job_id, row_num, raw_data, error_msg)
       VALUES ($1,$2,$3::jsonb,$4)`,
      jobId, rowNum, JSON.stringify(rawData), errorMsg,
    );
  }

  async completeJob(id: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_import_jobs
          SET status = 'COMPLETED', completed_at = now(), updated_at = now()
        WHERE id = $1`, id,
    );
  }

  async failJob(id: string, errorMsg: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_import_jobs
          SET status = 'FAILED', error_msg = $2, completed_at = now(), updated_at = now()
        WHERE id = $1`, id, errorMsg,
    );
  }

  // ── Mapping helpers (dashboard pre-flight) ────────────────────────────────

  // Given the headers from the user's uploaded CSV, return the best saved
  // mapping + an auto-inferred column map. Dashboard uses this to pre-fill
  // the mapping editor so the user only fixes the unmapped columns.
  suggestMapping(tenantId: string, headers: string[]) {
    return this.csvMapper.suggest({
      tenantId,
      headers,
      targetType: 'CONTACT',
    });
  }

  // Render the first ~20 rows under a candidate mapping. Returns which
  // headers are unmapped + which required fields are missing so the
  // dashboard can block the "Start import" button if e.g. email is absent.
  previewImport(
    tenantId: string,
    input: { columnMap: Record<string, string>; rows: Record<string, string>[] },
  ) {
    return this.csvMapper.preview({
      tenantId,
      targetType: 'CONTACT',
      columnMap: input.columnMap,
      rows: input.rows,
    });
  }

  async getErrors(jobId: string, projectId: string) {
    await this.getJob(jobId, projectId);
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT row_num, raw_data, error_msg, created_at
         FROM contact_import_errors WHERE job_id = $1 ORDER BY row_num LIMIT 1000`,
      jobId,
    );
  }
}
