// Audit log export — narrower scope than the full tenant export.
//
// SOC 2 evidence pulls + DSR responses frequently want *just* the
// audit log for a date range. Doing it through the tenant-export
// pipeline is overkill (that one queues a worker, restores into S3,
// signs a download). Audit log fits in a streaming CSV that we can
// emit synchronously even on a 50M-row tenant — the keyset-paginated
// SELECT is fast.
//
// We also ship the rolling hash chain alongside each row + a sidecar
// manifest with the start/end hash so the recipient can prove the
// export wasn't truncated.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { PrismaService } from '../common/prisma.service.js';

export interface AuditExportFilter {
  since: string;
  until?: string;
  actorId?: string;
  action?: string;
  resourceType?: string;
}

export interface AuditExportManifest {
  tenantId: string;
  generatedAt: string;
  filter: AuditExportFilter;
  rowsExported: number;
  firstRowHash: string | null;
  lastRowHash: string | null;
  // Sha-256 of the entire emitted CSV body. The recipient hashes their
  // download and compares; if it matches, the file wasn't tampered in
  // transit.
  csvSha256: string;
}

@Injectable()
export class AuditExportService {
  constructor(private readonly prisma: PrismaService) {}

  async export(input: {
    tenantId: string;
    filter: AuditExportFilter;
  }): Promise<{ stream: Readable; manifestPromise: Promise<AuditExportManifest> }> {
    if (!input.filter.since) throw new BadRequestException('filter.since is required');
    const since = new Date(input.filter.since);
    const until = input.filter.until ? new Date(input.filter.until) : new Date();
    if (until.getTime() <= since.getTime()) {
      throw new BadRequestException('until must be after since');
    }
    if (until.getTime() - since.getTime() > 366 * 24 * 60 * 60 * 1000) {
      throw new BadRequestException('audit exports are capped at 366 days per call');
    }

    const stream = new Readable({ read() {} });
    const hash = crypto.createHash('sha256');
    let manifestResolve!: (m: AuditExportManifest) => void;
    let manifestReject!: (err: Error) => void;
    const manifestPromise = new Promise<AuditExportManifest>((resolve, reject) => {
      manifestResolve = resolve;
      manifestReject = reject;
    });

    const header =
      'id,tenant_id,actor_id,actor_kind,action,resource_type,resource_id,occurred_at,prev_hash,row_hash,metadata_json\n';
    stream.push(header);
    hash.update(header);

    // Run the page loop on the next tick so the caller has the stream
    // wired into the HTTP response before we start pushing chunks.
    void (async () => {
      try {
        type Row = {
          id: string;
          tenantId: string;
          actorId: string | null;
          actorKind: string;
          action: string;
          resourceType: string;
          resourceId: string | null;
          metadataJson: Record<string, unknown> | null;
          prevHash: string | null;
          rowHash: string;
          createdAt: Date;
        };
        const PAGE = 5000;
        let cursor: { createdAt: Date; id: string } | null = null;
        let rowsExported = 0;
        let firstRowHash: string | null = null;
        let lastRowHash: string | null = null;

        while (true) {
          const params: unknown[] = [
            input.tenantId,
            since,
            until,
            PAGE,
          ];
          let cursorClause = '';
          if (cursor) {
            params.push(cursor.createdAt, cursor.id);
            cursorClause = `AND ("createdAt", id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
          }
          const filterClauses: string[] = [];
          if (input.filter.actorId) {
            params.push(input.filter.actorId);
            filterClauses.push(`AND "actorId" = $${params.length}::uuid`);
          }
          if (input.filter.action) {
            params.push(input.filter.action);
            filterClauses.push(`AND action = $${params.length}`);
          }
          if (input.filter.resourceType) {
            params.push(input.filter.resourceType);
            filterClauses.push(`AND "resourceType" = $${params.length}`);
          }

          const rows = await this.prisma.$queryRawUnsafe<Row[]>(
            `SELECT id, "tenantId", "actorId", "actorKind", action, "resourceType",
                    "resourceId", "metadataJson", "prevHash", "rowHash", "createdAt"
             FROM audit_events
             WHERE "tenantId" = $1::uuid
               AND "createdAt" >= $2::timestamptz
               AND "createdAt" <= $3::timestamptz
               ${cursorClause}
               ${filterClauses.join(' ')}
             ORDER BY "createdAt" ASC, id ASC
             LIMIT $4`,
            ...params,
          );
          if (rows.length === 0) break;

          for (const row of rows) {
            if (!firstRowHash) firstRowHash = row.rowHash;
            lastRowHash = row.rowHash;
            const line = csvLine([
              row.id,
              row.tenantId,
              row.actorId ?? '',
              row.actorKind,
              row.action,
              row.resourceType,
              row.resourceId ?? '',
              row.createdAt.toISOString(),
              row.prevHash ?? '',
              row.rowHash,
              JSON.stringify(row.metadataJson ?? {}),
            ]);
            stream.push(line);
            hash.update(line);
            rowsExported++;
          }

          if (rows.length < PAGE) break;
          const tail = rows[rows.length - 1];
          cursor = { createdAt: tail.createdAt, id: tail.id };
        }

        stream.push(null);
        manifestResolve({
          tenantId: input.tenantId,
          generatedAt: new Date().toISOString(),
          filter: input.filter,
          rowsExported,
          firstRowHash,
          lastRowHash,
          csvSha256: hash.digest('hex'),
        });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        stream.destroy(e);
        manifestReject(e);
      }
    })();

    return { stream, manifestPromise };
  }
}

// ---------- Helpers --------------------------------------------------------

function csvLine(fields: string[]): string {
  return fields.map(csvEscape).join(',') + '\n';
}

function csvEscape(value: string): string {
  if (value === null || value === undefined) return '';
  // RFC 4180: wrap in double quotes if the field contains a comma,
  // quote, CR, or LF; double any embedded quotes.
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
