import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ExportType =
  | 'CONTACTS'
  | 'MESSAGES'
  | 'CONVERSATIONS'
  | 'AUDIT'
  | 'SUPPRESSION'
  | 'BILLING'
  | 'DNC_EVENTS'
  | 'FULL';

export type ExportFormat = 'CSV' | 'NDJSON';
export type ExportDestination = 'COM0_S3' | 'TENANT_S3' | 'SFTP' | 'GCS' | 'AZURE_BLOB';
export type ExportStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

interface CreateExportInput {
  tenantId: string;
  projectId?: string;
  exportType: ExportType;
  format?: ExportFormat;
  dateFrom?: string;
  dateTo?: string;
  destination?: ExportDestination;
  destinationConfigEnc?: string;
  encrypt?: boolean;
  trigger?: 'MANUAL' | 'SCHEDULE' | 'DSR';
  scheduleId?: string;
  dsrRequestId?: string;
  requestedBy?: string;
}

interface CreateScheduleInput {
  tenantId: string;
  projectId?: string;
  name: string;
  exportType: ExportType;
  format?: ExportFormat;
  destination?: ExportDestination;
  destinationConfigEnc?: string;
  encrypt?: boolean;
  cronExpression: string;
  lookbackPeriod?: string;
}

interface Row { [key: string]: unknown }

@Injectable()
export class DataExportsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- One-time exports ---------------------------------------------

  listExports(tenantId: string, status?: ExportStatus, limit = 50) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM data_exports WHERE tenant_id = $1 AND status = $2
         ORDER BY created_at DESC LIMIT $3`,
        tenantId, status, limit,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM data_exports WHERE tenant_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      tenantId, limit,
    );
  }

  async getExport(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.*, array_agg(f.id) FILTER (WHERE f.id IS NOT NULL) AS file_ids
       FROM data_exports e
       LEFT JOIN data_export_files f ON f.export_id = e.id
       WHERE e.id = $1 AND e.tenant_id = $2
       GROUP BY e.id`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Export not found');
    return rows[0];
  }

  async createExport(input: CreateExportInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO data_exports
         (tenant_id, project_id, export_type, format, date_from, date_to,
          destination, destination_config_enc, encrypt, trigger,
          schedule_id, dsr_request_id, requested_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      input.tenantId,
      input.projectId ?? null,
      input.exportType,
      input.format ?? 'NDJSON',
      input.dateFrom ?? null,
      input.dateTo ?? null,
      input.destination ?? 'COM0_S3',
      input.destinationConfigEnc ?? null,
      input.encrypt ?? true,
      input.trigger ?? 'MANUAL',
      input.scheduleId ?? null,
      input.dsrRequestId ?? null,
      input.requestedBy ?? null,
    );
    return rows[0];
  }

  // ---------- Export worker callbacks --------------------------------------

  async markRunning(id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE data_exports SET status = 'RUNNING', started_at = now()
       WHERE id = $1 AND status = 'QUEUED' RETURNING *`,
      id,
    );
    if (!rows.length) throw new BadRequestException('Export is not QUEUED');
    return rows[0];
  }

  async markCompleted(id: string, opts: {
    rowsExported: number;
    bytesWritten: number;
    downloadUrl?: string;
    downloadUrlExpiresAt?: string;
  }) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE data_exports
       SET status = 'COMPLETED', completed_at = now(),
           rows_exported = $2, bytes_written = $3,
           download_url = $4, download_url_expires_at = $5
       WHERE id = $1 RETURNING *`,
      id,
      opts.rowsExported,
      opts.bytesWritten,
      opts.downloadUrl ?? null,
      opts.downloadUrlExpiresAt ?? null,
    );
    if (!rows.length) throw new NotFoundException('Export not found');
    return rows[0];
  }

  async markFailed(id: string, error: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE data_exports
       SET status = 'FAILED', error_message = $2, completed_at = now()
       WHERE id = $1 RETURNING *`,
      id, error,
    );
    if (!rows.length) throw new NotFoundException('Export not found');
    return rows[0];
  }

  async addFilePart(exportId: string, part: {
    partNum: number;
    storageKey: string;
    bytes?: number;
    rows?: number;
    checksumSha256?: string;
  }) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO data_export_files
         (export_id, part_num, storage_key, bytes, rows, checksum_sha256)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      exportId,
      part.partNum,
      part.storageKey,
      part.bytes ?? null,
      part.rows ?? null,
      part.checksumSha256 ?? null,
    );
    return rows[0];
  }

  listFiles(exportId: string, tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT f.* FROM data_export_files f
       JOIN data_exports e ON e.id = f.export_id
       WHERE f.export_id = $1 AND e.tenant_id = $2
       ORDER BY f.part_num`,
      exportId, tenantId,
    );
  }

  // ---------- Schedules ----------------------------------------------------

  listSchedules(tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM data_export_schedules
       WHERE tenant_id = $1 ORDER BY created_at`,
      tenantId,
    );
  }

  async createSchedule(input: CreateScheduleInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO data_export_schedules
         (tenant_id, project_id, name, export_type, format, destination,
          destination_config_enc, encrypt, cron_expression, lookback_period)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      input.tenantId,
      input.projectId ?? null,
      input.name,
      input.exportType,
      input.format ?? 'NDJSON',
      input.destination ?? 'COM0_S3',
      input.destinationConfigEnc ?? null,
      input.encrypt ?? true,
      input.cronExpression,
      input.lookbackPeriod ?? 'P1D',
    );
    return rows[0];
  }

  async setScheduleEnabled(id: string, tenantId: string, enabled: boolean) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE data_export_schedules
       SET enabled = $1, updated_at = now()
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      enabled, id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Schedule not found');
    return rows[0];
  }

  async deleteSchedule(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `DELETE FROM data_export_schedules
       WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Schedule not found');
  }

  async recordScheduleRun(id: string, status: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE data_export_schedules
       SET last_run_at = now(), last_run_status = $2, updated_at = now()
       WHERE id = $1`,
      id, status,
    );
  }

  // ---------- Expiry sweep (cron-callable) ---------------------------------

  sweepExpired() {
    return this.prisma.$executeRawUnsafe(
      `UPDATE data_exports SET status = 'EXPIRED'
       WHERE status = 'COMPLETED'
         AND download_url_expires_at IS NOT NULL
         AND download_url_expires_at < now()`,
    );
  }
}
