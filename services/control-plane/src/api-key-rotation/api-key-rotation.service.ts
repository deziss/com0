// API key rotation with dual-validity window.
//
// Hard cut-over rotation guarantees downtime: any caller still on the old
// key fails until they redeploy. The right pattern is a dual-validity
// overlap — provision the new key, let both validate for a window
// (default 7 days), then expire the old one automatically.
//
// Flow:
//   1. Operator calls `initiate(...)` — we provision a new ApiKey row
//      mirroring the old key's scope/permissions/IP allowlist, and
//      insert an `api_key_rotations` row tracking the handoff.
//   2. The new key's secret is returned ONCE in the response — the
//      operator copies it into their deploy. We persist only the hash.
//   3. The expiry worker (`expireDue()`) runs every 15m, finds rotations
//      whose `expires_old_at` has passed, revokes the old key, marks
//      the rotation EXPIRED. If the old key was used within 24h of
//      expiry we attach a warning so the operator sees they almost
//      missed the cut-over.
//   4. Operator can `cancel(...)` while still in PENDING — we delete
//      the new key and keep the old one active. Used when a deploy
//      goes sideways and they want to back out.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface RotationRow {
  id: string;
  tenantId: string;
  projectId: string;
  oldKeyId: string;
  newKeyId: string;
  status: 'PENDING' | 'EXPIRED' | 'CANCELLED';
  expiresOldAt: string;
  oldLastUsedAt: string | null;
  initiatedBy: string | null;
  initiatedAt: string;
  completedAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
}

export interface InitiateResult {
  rotation: RotationRow;
  // The new key's secret — returned ONCE. The operator must copy this
  // into their deploy; we only persist the hash.
  newSecret: string;
  newPrefix: string;
}

const DEFAULT_OVERLAP_DAYS = 7;
const MAX_OVERLAP_DAYS = 30;

@Injectable()
export class ApiKeyRotationService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Initiate ----------------------------------------------------

  async initiate(input: {
    tenantId: string;
    keyId: string;
    overlapDays?: number;
    initiatedBy: string;
  }): Promise<InitiateResult> {
    const overlapDays = input.overlapDays ?? DEFAULT_OVERLAP_DAYS;
    if (overlapDays < 1 || overlapDays > MAX_OVERLAP_DAYS) {
      throw new BadRequestException(
        `overlapDays must be between 1 and ${MAX_OVERLAP_DAYS}`,
      );
    }

    const oldKey = await this.prisma.apiKey.findFirst({
      where: { id: input.keyId, tenantId: input.tenantId, revokedAt: null },
    });
    if (!oldKey) throw new NotFoundException('api key not found or already revoked');

    // Reject if there's already a pending rotation for this key — chained
    // rotations make the expiry timeline ambiguous.
    const existing = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM api_key_rotations
       WHERE old_key_id = $1::uuid AND status = 'PENDING'`,
      input.keyId,
    );
    if (existing.length > 0) {
      throw new ConflictException('a rotation is already in flight for this key');
    }

    // Mint the new key. Prefix matches the old key's family so deploys
    // can grep their config without ambiguity ("com0_live_..." stays
    // "com0_live_..."). Secret is base64url 32-byte.
    const prefixFamily = oldKey.prefix.split('_').slice(0, 2).join('_');
    const newSecret = crypto.randomBytes(32).toString('base64url');
    const newPrefix = `${prefixFamily}_${newSecret.slice(0, 8)}`;
    // bcrypt would be ideal here — we mirror the existing api-keys
    // service contract which uses sha256 of `prefix:secret`. Service
    // owns the hash format; we just need parity with auth resolution.
    const newSecretHash = crypto
      .createHash('sha256')
      .update(`${newPrefix}:${newSecret}`)
      .digest('hex');

    const newKey = await this.prisma.apiKey.create({
      data: {
        tenantId: oldKey.tenantId,
        projectId: oldKey.projectId,
        scope: oldKey.scope,
        name: `${oldKey.name} (rotation)`,
        prefix: newPrefix,
        secretHash: newSecretHash,
        permissions: oldKey.permissions,
        ipAllowlist: oldKey.ipAllowlist,
        createdById: input.initiatedBy,
      },
    });

    const expiresOldAt = new Date(Date.now() + overlapDays * 24 * 60 * 60 * 1000);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO api_key_rotations
         (id, tenant_id, project_id, old_key_id, new_key_id, expires_old_at, initiated_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::uuid)`,
      id,
      oldKey.tenantId,
      oldKey.projectId ?? oldKey.tenantId,    // projects are required; fall back to tenant
      oldKey.id,
      newKey.id,
      expiresOldAt,
      input.initiatedBy,
    );

    const [row] = await this.prisma.$queryRawUnsafe<RawRotation[]>(
      `SELECT * FROM api_key_rotations WHERE id = $1::uuid`,
      id,
    );
    return { rotation: toRow(row), newSecret, newPrefix };
  }

  // ---------- Cancel ------------------------------------------------------

  async cancel(input: {
    tenantId: string;
    rotationId: string;
    reason: string;
  }): Promise<RotationRow> {
    const [existing] = await this.prisma.$queryRawUnsafe<RawRotation[]>(
      `SELECT * FROM api_key_rotations
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.rotationId,
      input.tenantId,
    );
    if (!existing) throw new NotFoundException('rotation not found');
    if (existing.status !== 'PENDING') {
      throw new ConflictException(`rotation already ${existing.status.toLowerCase()}`);
    }

    // Revoke the new (unused) key so it can't accidentally start working
    // later — the operator has explicitly backed out.
    await this.prisma.apiKey.update({
      where: { id: existing.new_key_id },
      data: { revokedAt: new Date() },
    });

    await this.prisma.$executeRawUnsafe(
      `UPDATE api_key_rotations
       SET status = 'CANCELLED', cancelled_at = now(), cancellation_reason = $2
       WHERE id = $1::uuid`,
      input.rotationId,
      input.reason.slice(0, 500),
    );

    const [row] = await this.prisma.$queryRawUnsafe<RawRotation[]>(
      `SELECT * FROM api_key_rotations WHERE id = $1::uuid`,
      input.rotationId,
    );
    return toRow(row);
  }

  // ---------- Read --------------------------------------------------------

  async list(input: { tenantId: string }): Promise<RotationRow[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRotation[]>(
      `SELECT * FROM api_key_rotations
       WHERE tenant_id = $1::uuid
       ORDER BY initiated_at DESC
       LIMIT 200`,
      input.tenantId,
    );
    return rows.map(toRow);
  }

  // ---------- Worker tick -------------------------------------------------

  // Scheduler fires this every 15m. Returns counters for telemetry.
  async expireDue(): Promise<{ expired: number; warnings: string[] }> {
    type DueRow = {
      id: string;
      old_key_id: string;
      tenant_id: string;
      expires_old_at: Date;
    };
    const due = await this.prisma.$queryRawUnsafe<DueRow[]>(
      `SELECT id, old_key_id, tenant_id, expires_old_at
       FROM api_key_rotations
       WHERE status = 'PENDING' AND expires_old_at <= now()
       LIMIT 200
       FOR UPDATE SKIP LOCKED`,
    );

    const warnings: string[] = [];
    let expired = 0;
    for (const row of due) {
      const oldKey = await this.prisma.apiKey.findUnique({
        where: { id: row.old_key_id },
      });
      const oldUsedRecently =
        oldKey?.lastUsedAt &&
        row.expires_old_at.getTime() - oldKey.lastUsedAt.getTime() < 24 * 60 * 60 * 1000;
      if (oldUsedRecently) {
        warnings.push(
          `rotation ${row.id}: old key was used in the last 24h before expiry — verify the new key is deployed everywhere`,
        );
      }

      await this.prisma.apiKey.update({
        where: { id: row.old_key_id },
        data: { revokedAt: new Date() },
      });
      await this.prisma.$executeRawUnsafe(
        `UPDATE api_key_rotations
         SET status = 'EXPIRED',
             completed_at = now(),
             old_last_used_at = $2
         WHERE id = $1::uuid`,
        row.id,
        oldKey?.lastUsedAt ?? null,
      );
      expired++;
    }
    return { expired, warnings };
  }
}

// ---------- Row mapping ----------------------------------------------------

interface RawRotation {
  id: string;
  tenant_id: string;
  project_id: string;
  old_key_id: string;
  new_key_id: string;
  status: 'PENDING' | 'EXPIRED' | 'CANCELLED';
  expires_old_at: Date;
  old_last_used_at: Date | null;
  initiated_by: string | null;
  initiated_at: Date;
  completed_at: Date | null;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
}

function toRow(r: RawRotation): RotationRow {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    oldKeyId: r.old_key_id,
    newKeyId: r.new_key_id,
    status: r.status,
    expiresOldAt: r.expires_old_at.toISOString(),
    oldLastUsedAt: r.old_last_used_at?.toISOString() ?? null,
    initiatedBy: r.initiated_by,
    initiatedAt: r.initiated_at.toISOString(),
    completedAt: r.completed_at?.toISOString() ?? null,
    cancelledAt: r.cancelled_at?.toISOString() ?? null,
    cancellationReason: r.cancellation_reason,
  };
}
