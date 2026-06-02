import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import * as crypto from 'node:crypto';

export type RegistryKind = 'FEDERAL' | 'STATE' | 'WIRELESS' | 'INDUSTRY';
export type RegistryStatus = 'ACTIVE' | 'DISABLED';
export type DncAction = 'BLOCK' | 'WARN' | 'IGNORE';

interface CreateRegistryInput {
  code: string;
  displayName: string;
  kind: RegistryKind;
  country: string;
  region?: string;
  syncMode?: string;
  syncEndpoint?: string;
  defaultAction?: DncAction;
  syncInterval?: string;
}

interface BulkLoadHashedInput {
  registryId: string;
  e164Numbers: string[];
}

interface BulkLoadPlainInput {
  registryId: string;
  e164Numbers: string[];
  metadataJson?: Record<string, unknown>;
}

interface CheckNumberInput {
  tenantId: string;
  projectId?: string;
  phoneNumber: string;
  channel: string;
}

interface Row { [key: string]: unknown }

function hashE164(number: string): { prefix: string; fullBytes: Buffer } {
  const full = crypto.createHash('sha256').update(number).digest();
  const prefix = full.slice(0, 4).toString('hex');
  return { prefix, fullBytes: full };
}

@Injectable()
export class DncRegistryService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Registry CRUD ------------------------------------------------

  listRegistries(status?: RegistryStatus) {
    if (status) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM dnc_registries WHERE status = $1 ORDER BY display_name`,
        status,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM dnc_registries ORDER BY display_name`,
    );
  }

  async getRegistry(id: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM dnc_registries WHERE id = $1`,
      id,
    );
    if (!rows.length) throw new NotFoundException('Registry not found');
    return rows[0];
  }

  async createRegistry(input: CreateRegistryInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO dnc_registries
         (code, display_name, kind, country, region, sync_mode,
          sync_endpoint, default_action, sync_interval)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (code) DO UPDATE
         SET display_name   = EXCLUDED.display_name,
             sync_endpoint  = EXCLUDED.sync_endpoint,
             default_action = EXCLUDED.default_action,
             updated_at     = now()
       RETURNING *`,
      input.code,
      input.displayName,
      input.kind,
      input.country,
      input.region ?? null,
      input.syncMode ?? 'API_PULL',
      input.syncEndpoint ?? null,
      input.defaultAction ?? 'BLOCK',
      input.syncInterval ?? 'P1D',
    );
    return rows[0];
  }

  async setStatus(id: string, status: RegistryStatus) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE dnc_registries SET status = $1, updated_at = now()
       WHERE id = $2 RETURNING *`,
      status, id,
    );
    if (!rows.length) throw new NotFoundException('Registry not found');
    return rows[0];
  }

  // ---------- Bulk load -----------------------------------------------------

  async bulkLoadHashed(input: BulkLoadHashedInput): Promise<{ loaded: number }> {
    if (!input.e164Numbers || input.e164Numbers.length === 0) return { loaded: 0 };
    let loaded = 0;
    // Insert in chunks of 500
    const chunk = 500;
    for (let i = 0; i < input.e164Numbers.length; i += chunk) {
      const slice = input.e164Numbers.slice(i, i + chunk);
      const values = slice
        .map((_, j) => `($1, $${j * 2 + 2}, $${j * 2 + 3})`)
        .join(', ');
      const params: unknown[] = [input.registryId];
      for (const num of slice) {
        const { prefix, fullBytes } = hashE164(num);
        params.push(prefix, fullBytes);
      }
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO dnc_entries_hashed (registry_id, hash_prefix, hash_full)
         VALUES ${values}
         ON CONFLICT (registry_id, hash_full) DO NOTHING`,
        ...params,
      );
      loaded += slice.length;
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE dnc_registries
       SET last_sync_at = now(), last_sync_count = $1, updated_at = now()
       WHERE id = $2`,
      loaded, input.registryId,
    );
    return { loaded };
  }

  async bulkLoadPlain(input: BulkLoadPlainInput): Promise<{ loaded: number }> {
    if (!input.e164Numbers || input.e164Numbers.length === 0) return { loaded: 0 };
    const chunk = 500;
    let loaded = 0;
    for (let i = 0; i < input.e164Numbers.length; i += chunk) {
      const slice = input.e164Numbers.slice(i, i + chunk);
      const values = slice.map((_, j) => `($1, $${j * 2 + 2}, $${j * 2 + 3})`).join(', ');
      const params: unknown[] = [input.registryId];
      const meta = JSON.stringify(input.metadataJson ?? {});
      for (const num of slice) { params.push(num, meta); }
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO dnc_entries (registry_id, phone_number, metadata_json)
         VALUES ${values}
         ON CONFLICT (registry_id, phone_number) DO NOTHING`,
        ...params,
      );
      loaded += slice.length;
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE dnc_registries
       SET last_sync_at = now(), last_sync_count = $1, updated_at = now()
       WHERE id = $2`,
      loaded, input.registryId,
    );
    return { loaded };
  }

  // ---------- Per-tenant subscriptions -------------------------------------

  listSubscriptions(tenantId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT s.*, r.display_name, r.kind, r.country
       FROM dnc_tenant_subscriptions s
       JOIN dnc_registries r ON r.id = s.registry_id
       WHERE s.tenant_id = $1
       ORDER BY r.display_name`,
      tenantId,
    );
  }

  async upsertSubscription(tenantId: string, registryId: string, action: DncAction, reason?: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO dnc_tenant_subscriptions (tenant_id, registry_id, action, reason)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, registry_id) DO UPDATE
         SET action = EXCLUDED.action, reason = EXCLUDED.reason
       RETURNING *`,
      tenantId, registryId, action, reason ?? null,
    );
    return rows[0];
  }

  async deleteSubscription(tenantId: string, registryId: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM dnc_tenant_subscriptions
       WHERE tenant_id = $1 AND registry_id = $2`,
      tenantId, registryId,
    );
  }

  // ---------- Core check (hot-path, called by dispatchers) -----------------

  async checkNumber(input: CheckNumberInput): Promise<{
    blocked: boolean;
    action: DncAction;
    registryId: string | null;
    registryCode: string | null;
  }> {
    const { prefix, fullBytes } = hashE164(input.phoneNumber);

    // Determine which registries to check for this tenant
    const registries = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT r.id, r.code, r.default_action,
              COALESCE(s.action, r.default_action) AS effective_action
       FROM dnc_registries r
       LEFT JOIN dnc_tenant_subscriptions s
         ON s.registry_id = r.id AND s.tenant_id = $1
       WHERE r.status = 'ACTIVE'
         AND COALESCE(s.action, r.default_action) != 'IGNORE'`,
      input.tenantId,
    );

    for (const reg of registries) {
      const action = reg['effective_action'] as DncAction;

      // Check hashed table
      const hashedHit = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT 1 FROM dnc_entries_hashed
         WHERE registry_id = $1
           AND hash_prefix  = $2
           AND hash_full    = $3
         LIMIT 1`,
        reg['id'], prefix, fullBytes,
      );

      // Check plain table
      const plainHit = await this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT 1 FROM dnc_entries
         WHERE registry_id = $1 AND phone_number = $2 LIMIT 1`,
        reg['id'], input.phoneNumber,
      );

      if (hashedHit.length || plainHit.length) {
        // Record the block event (without storing the full number)
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO dnc_block_events
             (tenant_id, project_id, registry_id, hash_prefix, channel, action)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          input.tenantId,
          input.projectId ?? null,
          reg['id'],
          prefix,
          input.channel,
          action,
        );
        return {
          blocked: action === 'BLOCK',
          action,
          registryId: reg['id'] as string,
          registryCode: reg['code'] as string,
        };
      }
    }

    return { blocked: false, action: 'IGNORE', registryId: null, registryCode: null };
  }

  // ---------- Block event log ----------------------------------------------

  listBlockEvents(tenantId: string, limit = 50) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.*, r.code AS registry_code, r.display_name
       FROM dnc_block_events e
       JOIN dnc_registries r ON r.id = e.registry_id
       WHERE e.tenant_id = $1
       ORDER BY e.blocked_at DESC
       LIMIT $2`,
      tenantId, limit,
    );
  }

  // ---------- Record sync result (called by sync worker) -------------------

  async recordSyncError(registryId: string, error: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE dnc_registries SET last_sync_error = $1, updated_at = now()
       WHERE id = $2`,
      error, registryId,
    );
  }
}
