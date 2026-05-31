import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';

export type IdentityStatus =
  | 'PENDING'
  | 'VERIFYING'
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'RETIRED'
  | 'REJECTED';

export type VerificationResult = 'PENDING' | 'PASSED' | 'FAILED' | 'SKIPPED';

interface CreateIdentityInput {
  tenantId: string;
  projectId: string;
  kind: string;
  displayName: string;
  address: string;
  provider?: string;
  providerId?: string;
  capabilities?: string[];
  countryCode?: string;
  isDefault?: boolean;
  configJson?: Record<string, unknown>;
  notes?: string;
}

interface Row { [key: string]: unknown }

const ALLOWED_TRANSITIONS: Partial<Record<IdentityStatus, IdentityStatus[]>> = {
  PENDING:    ['VERIFYING', 'ACTIVE', 'REJECTED'],
  VERIFYING:  ['ACTIVE', 'REJECTED', 'SUSPENDED'],
  ACTIVE:     ['SUSPENDED', 'RETIRED'],
  SUSPENDED:  ['ACTIVE', 'RETIRED'],
  REJECTED:   ['PENDING'],
};

@Injectable()
export class SenderIdentitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  // ---------- Identity CRUD ------------------------------------------------

  listIdentities(tenantId: string, projectId: string, opts: { kind?: string; status?: IdentityStatus } = {}) {
    const wheres = [`tenant_id = $1`, `project_id = $2`];
    const params: unknown[] = [tenantId, projectId];
    let i = 3;
    if (opts.kind) { wheres.push(`kind = $${i++}`); params.push(opts.kind); }
    if (opts.status) { wheres.push(`status = $${i++}`); params.push(opts.status); }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM sender_identities WHERE ${wheres.join(' AND ')} ORDER BY created_at DESC`,
      ...params,
    );
  }

  async getIdentity(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM sender_identities WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Sender identity not found');
    return rows[0];
  }

  async createIdentity(input: CreateIdentityInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO sender_identities
         (tenant_id, project_id, kind, display_name, address, provider,
          provider_id, capabilities, country_code, is_default, config_json, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.kind,
      input.displayName,
      input.address,
      input.provider ?? null,
      input.providerId ?? null,
      input.capabilities ?? [],
      input.countryCode ?? null,
      input.isDefault ?? false,
      JSON.stringify(input.configJson ?? {}),
      input.notes ?? null,
    );
    return rows[0];
  }

  async transition(
    id: string,
    tenantId: string,
    to: IdentityStatus,
    reason?: string,
    actorId?: string,
    actorKind = 'tenant_member',
    metadata?: Record<string, unknown>,
  ) {
    const identity = await this.getIdentity(id, tenantId);
    const from = identity['status'] as IdentityStatus;
    const allowed = ALLOWED_TRANSITIONS[from] ?? [];
    if (!allowed.includes(to)) {
      throw new BadRequestException(`Cannot transition identity from ${from} to ${to}`);
    }

    // PRE_EDIT snapshot — sender state changes (verify/retire/suspend)
    // are non-trivial to undo manually; snapshot keeps a rollback path.
    await this.snapshots
      .snapshot({
        tenantId,
        projectId: identity['projectId'] as string,
        resourceType: 'SENDER',
        resourceId: id,
        snapshot: identity as Record<string, unknown>,
        reason: 'PRE_EDIT',
        actorId,
        notes: `before sender transition ${from} → ${to}`,
      })
      .catch(() => undefined);

    const extraCols: string[] = [];
    if (to === 'ACTIVE') extraCols.push('verified_at = COALESCE(verified_at, now())');
    if (to === 'RETIRED') extraCols.push('retired_at = now()');
    const extraSql = extraCols.length ? ', ' + extraCols.join(', ') : '';

    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE sender_identities
       SET status = $1, updated_at = now() ${extraSql}
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      to, id, tenantId,
    );

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO sender_identity_events
         (identity_id, from_status, to_status, reason, actor_id, actor_kind, metadata_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      id, from, to, reason ?? null, actorId ?? null, actorKind,
      JSON.stringify(metadata ?? {}),
    );

    return rows[0];
  }

  async setDefault(id: string, tenantId: string, projectId: string) {
    const identity = await this.getIdentity(id, tenantId);
    // Unset current default for same kind
    await this.prisma.$executeRawUnsafe(
      `UPDATE sender_identities SET is_default = FALSE, updated_at = now()
       WHERE tenant_id = $1 AND project_id = $2 AND kind = $3 AND is_default = TRUE`,
      tenantId, projectId, identity['kind'],
    );
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE sender_identities SET is_default = TRUE, updated_at = now()
       WHERE id = $1 RETURNING *`,
      id,
    );
    return rows[0];
  }

  // ---------- Events -------------------------------------------------------

  listEvents(identityId: string, tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.* FROM sender_identity_events e
       JOIN sender_identities i ON i.id = e.identity_id
       WHERE e.identity_id = $1 AND i.tenant_id = $2
       ORDER BY e.occurred_at DESC`,
      identityId, tenantId,
    );
  }

  // ---------- Verifications ------------------------------------------------

  listVerifications(identityId: string, tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT v.* FROM sender_identity_verifications v
       JOIN sender_identities i ON i.id = v.identity_id
       WHERE v.identity_id = $1 AND i.tenant_id = $2
       ORDER BY v.created_at`,
      identityId, tenantId,
    );
  }

  async addVerification(identityId: string, checkKind: string, nextCheckAt?: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO sender_identity_verifications (identity_id, check_kind, next_check_at)
       VALUES ($1,$2,$3) RETURNING *`,
      identityId, checkKind, nextCheckAt ?? null,
    );
    return rows[0];
  }

  async recordVerificationResult(
    id: string,
    result: VerificationResult,
    detail?: string,
  ) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE sender_identity_verifications
       SET result = $1, detail = $2, checked_at = now()
       WHERE id = $3 RETURNING *`,
      result, detail ?? null, id,
    );
    if (!rows.length) throw new NotFoundException('Verification not found');
    return rows[0];
  }

  // ---------- Verification sweep (cron-callable) ---------------------------

  async sweepVerifications(): Promise<{ checked: number; passed: number; failed: number }> {
    const pending = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT v.*, i.kind, i.address, i.config_json
       FROM sender_identity_verifications v
       JOIN sender_identities i ON i.id = v.identity_id
       WHERE v.result = 'PENDING'
         AND (v.next_check_at IS NULL OR v.next_check_at <= now())
       LIMIT 100`,
    );

    let passed = 0;
    let failed = 0;

    for (const v of pending) {
      const result = await this.runCheck(v);
      await this.prisma.$executeRawUnsafe(
        `UPDATE sender_identity_verifications
         SET result = $1, checked_at = now(),
             retries_left = GREATEST(0, retries_left - 1)
         WHERE id = $2`,
        result.passed ? 'PASSED' : (v['retries_left'] as number) > 1 ? 'PENDING' : 'FAILED',
        v['id'],
      );
      if (result.passed) passed++;
      else if ((v['retries_left'] as number) <= 1) failed++;

      // If all verifications for this identity passed → transition to ACTIVE
      if (result.passed) {
        const remaining = await this.prisma.$queryRawUnsafe<Row[]>(
          `SELECT id FROM sender_identity_verifications
           WHERE identity_id = $1 AND result NOT IN ('PASSED','SKIPPED')`,
          v['identity_id'],
        );
        if (!remaining.length) {
          const identity = await this.prisma.$queryRawUnsafe<Row[]>(
            `SELECT tenant_id FROM sender_identities WHERE id = $1`, v['identity_id'],
          );
          if (identity.length && identity[0]['tenant_id']) {
            await this.transition(
              v['identity_id'] as string,
              identity[0]['tenant_id'] as string,
              'ACTIVE',
              'All verifications passed',
              undefined,
              'auto',
            ).catch(() => {});
          }
        }
      }
    }

    return { checked: pending.length, passed, failed };
  }

  private async runCheck(v: Row): Promise<{ passed: boolean; detail?: string }> {
    // Stub: real implementations for DNS, OTP, WABA etc go in dedicated adapters.
    // Return PASSED for non-DNS checks to avoid blocking local dev.
    const kind = v['check_kind'] as string;
    if (kind.startsWith('DNS_')) {
      // Would do actual DNS lookup here
      return { passed: false, detail: 'DNS check not yet implemented in this stub' };
    }
    return { passed: true, detail: 'Auto-passed (stub)' };
  }
}
