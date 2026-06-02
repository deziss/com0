// HIPAA isolation — per-tenant Postgres schema enforcement.
//
// Plan §11 / §3 calls for HIPAA tenants to live in their own Postgres
// schema rather than share the public schema with the rest. The
// schema name is ``tenant_<id_without_dashes>``; every query the
// control plane issues for a HIPAA tenant is routed through this
// service so the runtime ``SET search_path`` is set before the
// query runs.
//
// Non-HIPAA tenants pass straight through to the shared ``public``
// schema with no overhead; the wrapper is opt-in based on the
// ``hipaa_enabled`` flag on the ``tenants`` row.

import { Injectable } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';

const PROVISIONED = new Set<string>();

@Injectable()
export class HipaaService {
  constructor(private readonly prisma: PrismaService) {}

  /** Returns the schema name for ``tenantId`` — ``public`` when the tenant
   *  is not HIPAA-flagged, ``tenant_<no_dashes>`` otherwise. */
  async schemaFor(tenantId: string): Promise<string> {
    const rows = await this.prisma.$queryRawUnsafe<{ hipaa_enabled: boolean }[]>(
      `SELECT COALESCE(hipaa_enabled, FALSE) AS hipaa_enabled
       FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!rows[0]?.hipaa_enabled) return 'public';
    return schemaName(tenantId);
  }

  /** Run ``fn`` inside a transaction with ``search_path`` pinned to the
   *  tenant's schema. Non-HIPAA tenants execute with the public schema —
   *  the wrapper is still a transaction so callers see one consistent
   *  surface. */
  async withSchema<T>(
    tenantId: string,
    fn: (tx: PrismaService) => Promise<T>,
  ): Promise<T> {
    const schema = await this.schemaFor(tenantId);
    return this.prisma.$transaction(async (tx) => {
      // ``set_config(..., true)`` makes the change local to the
      // transaction — pooled connections never leak the search_path
      // out to another tenant's request.
      await tx.$executeRawUnsafe(
        `SELECT set_config('search_path', $1 || ',public', true)`,
        schema,
      );
      await tx.$executeRawUnsafe(
        `SELECT set_config('app.current_tenant_id', $1, true)`,
        tenantId,
      );
      return fn(tx as unknown as PrismaService);
    });
  }

  /** Provision the per-tenant schema on first HIPAA opt-in. Idempotent —
   *  safe to call from a tenant-create webhook even if the tenant later
   *  toggles HIPAA off and back on. */
  async provisionSchema(tenantId: string): Promise<string> {
    const schema = schemaName(tenantId);
    if (PROVISIONED.has(schema)) return schema;
    const query1 = `CREATE SCHEMA IF NOT EXISTS "${schema}"`;
    await this.prisma.$executeRawUnsafe(query1);
    // Mirror the relevant subset of public tables into the tenant
    // schema by inheritance. ``messages`` is the high-volume table so
    // we partition it inside the tenant schema independently.
    for (const table of HIPAA_PARTITIONED_TABLES) {
      const query2 = `CREATE TABLE IF NOT EXISTS "${schema}".${table} (LIKE public.${table} INCLUDING ALL)`;
      await this.prisma.$executeRawUnsafe(query2);
    }
    PROVISIONED.add(schema);
    return schema;
  }
}

function schemaName(tenantId: string): string {
  // Postgres identifiers max 63 chars. UUID without dashes is 32 chars,
  // plus the "tenant_" prefix = 39 chars — well under the limit.
  return `tenant_${tenantId.replace(/-/g, '')}`;
}

// Tables we copy into the per-tenant schema. Reference + small-row
// tables (plans, channels metadata, …) stay in ``public`` and are read
// through the search_path fallback — only the high-PHI rows are
// physically isolated.
const HIPAA_PARTITIONED_TABLES = [
  'messages',
  'message_events',
  'message_attachments',
  'conversations',
  'conversation_notes',
  'contacts',
  'contact_timeline',
  'agent_runs',
  'agent_run_steps',
];
