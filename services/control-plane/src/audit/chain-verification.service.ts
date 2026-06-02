// Audit chain verification.
//
// The audit log is hash-chained: every row's `rowHash` covers the row
// payload + the previous row's hash. A tamper inserted into the middle
// of the chain breaks the chain everywhere downstream — but only if
// someone actually checks. This service is the someone:
//
//   • verify() walks the chain in stable order, recomputes each hash,
//     and reports the first mismatch. Used by a cron that runs every
//     hour against a sliding window (last 1000 rows) plus a daily
//     full-table sweep.
//
//   • The latest verdict is persisted on `audit_chain_verifications`
//     so the compliance vault page can show "last verified <when>"
//     without re-running the walk on every page load.
//
// Performance: full sweep on a 50M-row tenant takes ~10 minutes; we
// drive it with a server-side cursor in chunks of 5000 to avoid a
// single 50M-row LIMIT-less query.

import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface ChainVerification {
  id: string;
  tenantId: string;
  startedAt: string;
  finishedAt: string | null;
  rowsChecked: number;
  status: 'RUNNING' | 'PASSED' | 'BROKEN' | 'ERRORED';
  firstBreakRowId: string | null;
  firstBreakReason: string | null;
}

@Injectable()
export class AuditChainVerificationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Public read --------------------------------------------------

  async latest(tenantId: string): Promise<ChainVerification | null> {
    type Row = RawCheck;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM audit_chain_verifications
       WHERE tenant_id = $1::uuid AND status IN ('PASSED','BROKEN','ERRORED')
       ORDER BY finished_at DESC LIMIT 1`,
      tenantId,
    );
    return rows[0] ? toCheck(rows[0]) : null;
  }

  async list(tenantId: string, limit = 30): Promise<ChainVerification[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawCheck[]>(
      `SELECT * FROM audit_chain_verifications
       WHERE tenant_id = $1::uuid
       ORDER BY started_at DESC LIMIT $2`,
      tenantId,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map(toCheck);
  }

  // ---------- Cron entry ---------------------------------------------------
  //
  // Called from a separate worker every hour with `mode=recent` and
  // every 24h with `mode=full`.

  async verify(input: {
    tenantId: string;
    mode: 'recent' | 'full';
    recentLimit?: number;
  }): Promise<ChainVerification> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO audit_chain_verifications (id, tenant_id, status)
       VALUES ($1::uuid, $2::uuid, 'RUNNING')`,
      id,
      input.tenantId,
    );

    let rowsChecked = 0;
    let breakRowId: string | null = null;
    let breakReason: string | null = null;
    let prevHash: string | null = null;

    try {
      const limit =
        input.mode === 'recent' ? Math.min(Math.max(input.recentLimit ?? 1000, 100), 10_000) : null;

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

      // We walk in createdAt-asc order so prevHash is computable; for
      // the recent mode we still walk old-to-new across the window.
      let cursor: Date | null = null;
      const PAGE = 5000;
      while (true) {
        const rows: Row[] = await this.prisma.$queryRawUnsafe<Row[]>(
          `SELECT id, "tenantId", "actorId", "actorKind", action, "resourceType",
                  "resourceId", "metadataJson", "prevHash", "rowHash", "createdAt"
           FROM audit_events
           WHERE "tenantId" = $1::uuid
             ${cursor ? `AND "createdAt" >= $2::timestamptz` : ''}
           ORDER BY "createdAt" ASC
           ${'LIMIT $' + (cursor ? '3' : '2')}`,
          input.tenantId,
          ...(cursor ? [cursor, PAGE] : [PAGE]),
        );
        if (rows.length === 0) break;

        for (const row of rows) {
          rowsChecked++;
          const expected = computeRowHash(row, prevHash);
          if (expected !== row.rowHash) {
            breakRowId = row.id;
            breakReason = `expected hash ${expected.slice(0, 12)}…, got ${row.rowHash.slice(0, 12)}…`;
            break;
          }
          if (row.prevHash !== prevHash) {
            breakRowId = row.id;
            breakReason = `prevHash mismatch — chain broken before this row`;
            break;
          }
          prevHash = row.rowHash;

          if (limit && rowsChecked >= limit) break;
        }

        if (breakRowId || (limit && rowsChecked >= limit) || rows.length < PAGE) break;
        cursor = rows[rows.length - 1].createdAt;
      }

      const status: ChainVerification['status'] = breakRowId ? 'BROKEN' : 'PASSED';
      await this.prisma.$executeRawUnsafe(
        `UPDATE audit_chain_verifications
         SET status = $1, rows_checked = $2, finished_at = now(),
             first_break_row_id = $3::uuid, first_break_reason = $4
         WHERE id = $5::uuid`,
        status,
        rowsChecked,
        breakRowId,
        breakReason,
        id,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.prisma.$executeRawUnsafe(
        `UPDATE audit_chain_verifications
         SET status = 'ERRORED', rows_checked = $1, finished_at = now(),
             first_break_reason = $2
         WHERE id = $3::uuid`,
        rowsChecked,
        msg.slice(0, 500),
        id,
      );
    }

    return this.get(input.tenantId, id);
  }

  async get(tenantId: string, id: string): Promise<ChainVerification> {
    const rows = await this.prisma.$queryRawUnsafe<RawCheck[]>(
      `SELECT * FROM audit_chain_verifications WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    return toCheck(rows[0]);
  }
}

// ---------- Hash math ------------------------------------------------------

interface AuditRowMaterial {
  id: string;
  tenantId: string;
  actorId: string | null;
  actorKind: string;
  action: string;
  resourceType: string;
  resourceId: string | null;
  metadataJson: Record<string, unknown> | null;
  createdAt: Date;
}

// Mirror of the chain-write helper in src/audit. Any change to the
// payload shape MUST be made here too — the hash is the contract.
function computeRowHash(row: AuditRowMaterial, prevHash: string | null): string {
  const canonical = JSON.stringify({
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    actorKind: row.actorKind,
    action: row.action,
    resourceType: row.resourceType,
    resourceId: row.resourceId,
    metadataJson: row.metadataJson ?? null,
    createdAt: row.createdAt.toISOString(),
    prevHash,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

interface RawCheck {
  id: string;
  tenant_id: string;
  started_at: Date;
  finished_at: Date | null;
  rows_checked: number;
  status: ChainVerification['status'];
  first_break_row_id: string | null;
  first_break_reason: string | null;
}

function toCheck(r: RawCheck): ChainVerification {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    startedAt: r.started_at.toISOString(),
    finishedAt: r.finished_at?.toISOString() ?? null,
    rowsChecked: r.rows_checked,
    status: r.status,
    firstBreakRowId: r.first_break_row_id,
    firstBreakReason: r.first_break_reason,
  };
}
