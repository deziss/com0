// Reseller / agency tenant hierarchy.
//
// Models the "agency-of-tenants" pattern as a flat parent → N children
// graph. We deliberately *don't* allow nested resellers — every
// additional layer compounds the tax / billing / margin attribution
// burden and creates ambiguity about who's legally selling to whom.
//
// Two billing modes:
//   PASS_THROUGH  — child gets invoiced directly by Com0; agency sees
//                   usage on a dashboard but doesn't bill.
//   AGENCY_BILLED — child pays the agency, Com0 invoices the agency
//                   for aggregated usage. The margin ledger captures
//                   the agency's cut per period for audit.
//
// Permissions: the agency can be read-only, write, or full-billing on
// each child. Stored as a JSONB matrix so we can grow new permissions
// without migrations.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type BillingMode = 'PASS_THROUGH' | 'AGENCY_BILLED';
export type RelationshipState = 'ACTIVE' | 'PAUSED' | 'TERMINATED';

export interface ResellerRelationship {
  id: string;
  parentTenantId: string;
  childTenantId: string;
  marginBps: number;
  billingMode: BillingMode;
  whitelabelBrand: Record<string, unknown> | null;
  permissions: Record<string, unknown>;
  state: RelationshipState;
  createdAt: string;
  updatedAt: string;
  terminatedAt: string | null;
}

export interface MarginLedgerRow {
  id: string;
  relationshipId: string;
  periodStart: string;
  periodEnd: string;
  platformCostCents: number;
  agencyMarginCents: number;
  state: 'PENDING' | 'INVOICED' | 'VOIDED';
  invoiceRef: string | null;
  createdAt: string;
}

@Injectable()
export class ResellerAccountsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Relationship CRUD ------------------------------------------

  async createRelationship(input: {
    parentTenantId: string;
    childTenantId: string;
    marginBps?: number;
    billingMode?: BillingMode;
    whitelabelBrand?: Record<string, unknown>;
    permissions?: Record<string, unknown>;
    createdBy: string;
  }): Promise<ResellerRelationship> {
    if (input.parentTenantId === input.childTenantId) {
      throw new BadRequestException('parent and child cannot be the same tenant');
    }
    // Reject nesting: refuse if the proposed parent is *already* a child
    // of someone, or the proposed child is already a parent.
    type Row = { count: bigint };
    const [parentIsChild] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count FROM reseller_relationships
       WHERE child_tenant_id = $1::uuid AND state = 'ACTIVE'`,
      input.parentTenantId,
    );
    if (Number(parentIsChild.count) > 0) {
      throw new ConflictException('proposed parent is already a child in another reseller relationship');
    }
    const [childIsParent] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count FROM reseller_relationships
       WHERE parent_tenant_id = $1::uuid AND state = 'ACTIVE'`,
      input.childTenantId,
    );
    if (Number(childIsParent.count) > 0) {
      throw new ConflictException('proposed child is already a parent in another reseller relationship');
    }
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO reseller_relationships
           (id, parent_tenant_id, child_tenant_id, margin_bps, billing_mode,
            whitelabel_brand, permissions, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, COALESCE($4, 0),
                 COALESCE($5, 'PASS_THROUGH'),
                 $6::jsonb,
                 COALESCE($7::jsonb, '{"read":true,"write":false,"billing":false}'::jsonb),
                 $8::uuid)`,
        id,
        input.parentTenantId,
        input.childTenantId,
        input.marginBps,
        input.billingMode,
        input.whitelabelBrand ? JSON.stringify(input.whitelabelBrand) : null,
        input.permissions ? JSON.stringify(input.permissions) : null,
        input.createdBy,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException('child already has a parent');
      }
      throw err;
    }
    return (await this.getRelationship({ id }))!;
  }

  async updatePermissions(input: {
    relationshipId: string;
    parentTenantId: string;
    permissions: Record<string, unknown>;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE reseller_relationships
       SET permissions = $3::jsonb, updated_at = now()
       WHERE id = $1::uuid AND parent_tenant_id = $2::uuid`,
      input.relationshipId,
      input.parentTenantId,
      JSON.stringify(input.permissions),
    );
    if (result === 0) throw new NotFoundException('relationship not found');
  }

  async updateMargin(input: {
    relationshipId: string;
    parentTenantId: string;
    marginBps: number;
  }): Promise<void> {
    if (input.marginBps < 0 || input.marginBps > 100_000) {
      throw new BadRequestException('marginBps must be 0..100000');
    }
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE reseller_relationships
       SET margin_bps = $3, updated_at = now()
       WHERE id = $1::uuid AND parent_tenant_id = $2::uuid`,
      input.relationshipId,
      input.parentTenantId,
      input.marginBps,
    );
    if (result === 0) throw new NotFoundException('relationship not found');
  }

  async setState(input: {
    relationshipId: string;
    parentTenantId: string;
    state: RelationshipState;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE reseller_relationships
       SET state = $3,
           terminated_at = CASE WHEN $3 = 'TERMINATED' THEN now() ELSE terminated_at END,
           updated_at = now()
       WHERE id = $1::uuid AND parent_tenant_id = $2::uuid`,
      input.relationshipId,
      input.parentTenantId,
      input.state,
    );
    if (result === 0) throw new NotFoundException('relationship not found');
  }

  // ---------- Read --------------------------------------------------------

  async getRelationship(input: { id: string }): Promise<ResellerRelationship | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRelationship[]>(
      `SELECT * FROM reseller_relationships WHERE id = $1::uuid`,
      input.id,
    );
    return row ? toRelationship(row) : null;
  }

  // Agency-side: list all the children I own.
  async childrenOf(parentTenantId: string): Promise<ResellerRelationship[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRelationship[]>(
      `SELECT * FROM reseller_relationships
       WHERE parent_tenant_id = $1::uuid
       ORDER BY created_at DESC`,
      parentTenantId,
    );
    return rows.map(toRelationship);
  }

  // Child-side: who owns me?
  async parentOf(childTenantId: string): Promise<ResellerRelationship | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRelationship[]>(
      `SELECT * FROM reseller_relationships
       WHERE child_tenant_id = $1::uuid AND state = 'ACTIVE'`,
      childTenantId,
    );
    return row ? toRelationship(row) : null;
  }

  // Permission check used by the agency dashboard when an operator tries
  // to act on a child tenant.
  async canActOnChild(input: {
    parentTenantId: string;
    childTenantId: string;
    permission: string;
  }): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<{ permissions: Record<string, unknown>; state: RelationshipState }[]>(
      `SELECT permissions, state FROM reseller_relationships
       WHERE parent_tenant_id = $1::uuid AND child_tenant_id = $2::uuid`,
      input.parentTenantId,
      input.childTenantId,
    );
    if (!row || row.state !== 'ACTIVE') return false;
    const perms = row.permissions as Record<string, unknown>;
    return perms[input.permission] === true;
  }

  // ---------- Margin ledger ----------------------------------------------

  async recordMargin(input: {
    relationshipId: string;
    periodStart: string;
    periodEnd: string;
    platformCostCents: number;
    agencyMarginCents: number;
  }): Promise<MarginLedgerRow> {
    const id = crypto.randomUUID();
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO reseller_margin_ledger
           (id, relationship_id, period_start, period_end, platform_cost_cents, agency_margin_cents)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)`,
        id,
        input.relationshipId,
        new Date(input.periodStart),
        new Date(input.periodEnd),
        input.platformCostCents,
        input.agencyMarginCents,
      );
    } catch (err) {
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException('margin row for this period already exists');
      }
      throw err;
    }
    return (await this.getMarginRow(id))!;
  }

  async markMarginInvoiced(input: { id: string; invoiceRef: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE reseller_margin_ledger
       SET state = 'INVOICED', invoice_ref = $2
       WHERE id = $1::uuid AND state = 'PENDING'`,
      input.id,
      input.invoiceRef,
    );
  }

  async getMarginRow(id: string): Promise<MarginLedgerRow | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawMargin[]>(
      `SELECT * FROM reseller_margin_ledger WHERE id = $1::uuid`,
      id,
    );
    return row ? toMargin(row) : null;
  }

  async marginHistory(input: {
    relationshipId: string;
    limit?: number;
  }): Promise<MarginLedgerRow[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    const rows = await this.prisma.$queryRawUnsafe<RawMargin[]>(
      `SELECT * FROM reseller_margin_ledger
       WHERE relationship_id = $1::uuid
       ORDER BY period_start DESC
       LIMIT $2`,
      input.relationshipId,
      limit,
    );
    return rows.map(toMargin);
  }
}

interface RawRelationship {
  id: string;
  parent_tenant_id: string;
  child_tenant_id: string;
  margin_bps: number;
  billing_mode: BillingMode;
  whitelabel_brand: Record<string, unknown> | null;
  permissions: Record<string, unknown>;
  state: RelationshipState;
  created_at: Date;
  updated_at: Date;
  terminated_at: Date | null;
}

interface RawMargin {
  id: string;
  relationship_id: string;
  period_start: Date;
  period_end: Date;
  platform_cost_cents: bigint | number;
  agency_margin_cents: bigint | number;
  state: 'PENDING' | 'INVOICED' | 'VOIDED';
  invoice_ref: string | null;
  created_at: Date;
}

function toRelationship(r: RawRelationship): ResellerRelationship {
  return {
    id: r.id,
    parentTenantId: r.parent_tenant_id,
    childTenantId: r.child_tenant_id,
    marginBps: r.margin_bps,
    billingMode: r.billing_mode,
    whitelabelBrand: r.whitelabel_brand,
    permissions: r.permissions,
    state: r.state,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    terminatedAt: r.terminated_at?.toISOString() ?? null,
  };
}

function toMargin(r: RawMargin): MarginLedgerRow {
  return {
    id: r.id,
    relationshipId: r.relationship_id,
    periodStart: r.period_start.toISOString(),
    periodEnd: r.period_end.toISOString(),
    platformCostCents: Number(r.platform_cost_cents),
    agencyMarginCents: Number(r.agency_margin_cents),
    state: r.state,
    invoiceRef: r.invoice_ref,
    createdAt: r.created_at.toISOString(),
  };
}
