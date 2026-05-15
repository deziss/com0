// Region failover orchestration.
//
// State machine for the "drain region X to region Y" decision:
//
//   PROPOSED  ─ approve ─►  APPROVED  ─ start ─► EXECUTING ─ ok ───► COMPLETED
//      │                       │                      │
//      └── reject ─► REJECTED  └── reject ─► REJECTED └── err ──► FAILED
//                                                      │
//                                                      └ rollback ► ROLLED_BACK
//
// Why we *propose* before *approve*: a failover affects every tenant in
// the region (each one gets routed somewhere new, often picks up latency,
// sometimes loses recent log tail). We want a human on-call to look the
// plan over before pulling the trigger, even when the region-health
// watcher auto-detected the outage. Auto-execute is intentionally not
// possible — too easy to lose money on a false positive.
//
// Why we keep `excluded_tenant_ids`: HIPAA/FedRAMP/EU-residency tenants
// can't move regions at all (data residency contract). The proposer
// computes that list from tenant.metadata up front so the approver sees
// a complete picture of who *can't* be moved.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type PlanStatus =
  | 'PROPOSED' | 'APPROVED' | 'EXECUTING' | 'COMPLETED'
  | 'FAILED' | 'ROLLED_BACK' | 'REJECTED';

export type StepStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SKIPPED';

export interface FailoverPlan {
  id: string;
  sourceRegion: string;
  targetRegion: string;
  reason: string;
  triggerSource: 'MANUAL' | 'AUTO_PROPOSED';
  status: PlanStatus;
  services: string[];
  tenantIds: string[];
  excludedTenantIds: string[];
  proposedBy: string | null;
  proposedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  rolledBackAt: string | null;
  notes: string | null;
}

export interface FailoverStep {
  id: string;
  planId: string;
  stepType: string;
  targetKind: string;
  targetId: string;
  status: StepStatus;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  createdAt: string;
}

@Injectable()
export class RegionFailoverService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Plan lifecycle ---------------------------------------------

  async list(filter: { status?: PlanStatus; sourceRegion?: string } = {}): Promise<FailoverPlan[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.sourceRegion) {
      params.push(filter.sourceRegion);
      clauses.push(`source_region = $${params.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await this.prisma.$queryRawUnsafe<RawPlan[]>(
      `SELECT * FROM region_failover_plans ${where} ORDER BY proposed_at DESC LIMIT 200`,
      ...params,
    );
    return rows.map(toPlan);
  }

  async get(id: string): Promise<FailoverPlan> {
    const rows = await this.prisma.$queryRawUnsafe<RawPlan[]>(
      `SELECT * FROM region_failover_plans WHERE id = $1::uuid`,
      id,
    );
    if (!rows.length) throw new NotFoundException(`failover plan ${id} not found`);
    return toPlan(rows[0]);
  }

  // The proposer captures *which* multi-region tenants will move, and
  // *which* are pinned (excluded). This snapshot is what the approver acts
  // on, so it stays a stable record even if tenant configs change mid-flight.
  async propose(input: {
    sourceRegion: string;
    targetRegion: string;
    reason: string;
    triggerSource?: 'MANUAL' | 'AUTO_PROPOSED';
    services?: string[];
    proposedBy?: string;
    notes?: string;
  }): Promise<FailoverPlan> {
    if (input.sourceRegion === input.targetRegion) {
      throw new BadRequestException('source and target regions must differ');
    }
    if (!input.reason || input.reason.length < 3) {
      throw new BadRequestException('reason is required');
    }
    const { tenantIds, excludedTenantIds } = await this.snapshotTenants(input.sourceRegion);

    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO region_failover_plans
        (id, source_region, target_region, reason, trigger_source,
         services, tenant_ids, excluded_tenant_ids, proposed_by, notes)
       VALUES ($1::uuid,$2,$3,$4,$5,$6::text[],$7::uuid[],$8::uuid[],$9,$10)`,
      id, input.sourceRegion, input.targetRegion, input.reason,
      input.triggerSource ?? 'MANUAL',
      input.services ?? [],
      tenantIds, excludedTenantIds,
      input.proposedBy ?? null, input.notes ?? null,
    );
    return this.get(id);
  }

  async approve(id: string, approvedBy: string): Promise<FailoverPlan> {
    const plan = await this.get(id);
    if (plan.status !== 'PROPOSED') {
      throw new BadRequestException(`plan ${id} is ${plan.status}; can only approve PROPOSED`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE region_failover_plans
         SET status = 'APPROVED', approved_by = $1, approved_at = now()
       WHERE id = $2::uuid`,
      approvedBy, id,
    );
    return this.get(id);
  }

  async reject(id: string, reason: string): Promise<FailoverPlan> {
    const plan = await this.get(id);
    if (plan.status !== 'PROPOSED' && plan.status !== 'APPROVED') {
      throw new BadRequestException(`plan ${id} is ${plan.status}; can only reject PROPOSED or APPROVED`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE region_failover_plans
         SET status = 'REJECTED', notes = COALESCE(notes,'') || E'\nREJECTED: ' || $1
       WHERE id = $2::uuid`,
      reason, id,
    );
    return this.get(id);
  }

  // start() seeds the step rows and marks the plan EXECUTING. The actual
  // step execution is the failover-runner worker's job; it claims rows
  // from `region_failover_steps` and calls back into completeStep().
  async start(id: string): Promise<FailoverPlan> {
    const plan = await this.get(id);
    if (plan.status !== 'APPROVED') {
      throw new BadRequestException(`plan ${id} is ${plan.status}; can only start APPROVED`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE region_failover_plans
         SET status = 'EXECUTING', started_at = now()
       WHERE id = $1::uuid`,
      id,
    );
    // Seed steps. One TENANT_DRAIN per tenant, one SERVICE_DRAIN per service,
    // a CUTOVER at the end, and a VERIFY.
    const services = plan.services.length ? plan.services : ['*'];
    for (const tId of plan.tenantIds) {
      await this.insertStep(id, 'TENANT_DRAIN', 'tenant', tId);
    }
    for (const svc of services) {
      await this.insertStep(id, 'SERVICE_DRAIN', 'service', svc);
    }
    await this.insertStep(id, 'CUTOVER', 'region', plan.targetRegion);
    await this.insertStep(id, 'VERIFY', 'region', plan.targetRegion);
    return this.get(id);
  }

  async completeStep(stepId: string, ok: boolean, error?: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE region_failover_steps
         SET status = $1,
             completed_at = now(),
             error = $2,
             started_at = COALESCE(started_at, now())
       WHERE id = $3::uuid`,
      ok ? 'COMPLETED' : 'FAILED', error ?? null, stepId,
    );
    // If any step failed, mark plan FAILED. If all done, mark COMPLETED.
    const planRow = await this.prisma.$queryRawUnsafe<{ plan_id: string }[]>(
      `SELECT plan_id FROM region_failover_steps WHERE id = $1::uuid`,
      stepId,
    );
    if (!planRow.length) return;
    const planId = planRow[0].plan_id;
    const counts = await this.prisma.$queryRawUnsafe<{
      total: number; pending: number; failed: number;
    }[]>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('PENDING','RUNNING'))::int AS pending,
              COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed
         FROM region_failover_steps WHERE plan_id = $1::uuid`,
      planId,
    );
    const { pending, failed } = counts[0];
    if (failed > 0) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE region_failover_plans
           SET status = 'FAILED', completed_at = now()
         WHERE id = $1::uuid AND status = 'EXECUTING'`,
        planId,
      );
    } else if (pending === 0) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE region_failover_plans
           SET status = 'COMPLETED', completed_at = now()
         WHERE id = $1::uuid AND status = 'EXECUTING'`,
        planId,
      );
    }
  }

  async listSteps(planId: string): Promise<FailoverStep[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawStep[]>(
      `SELECT * FROM region_failover_steps WHERE plan_id = $1::uuid ORDER BY created_at ASC`,
      planId,
    );
    return rows.map(toStep);
  }

  async rollback(id: string, reason: string): Promise<FailoverPlan> {
    const plan = await this.get(id);
    if (plan.status !== 'COMPLETED' && plan.status !== 'FAILED' && plan.status !== 'EXECUTING') {
      throw new BadRequestException(`plan ${id} is ${plan.status}; cannot rollback`);
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE region_failover_plans
         SET status = 'ROLLED_BACK', rolled_back_at = now(),
             notes = COALESCE(notes,'') || E'\nROLLBACK: ' || $1
       WHERE id = $2::uuid`,
      reason, id,
    );
    return this.get(id);
  }

  // ---------- Helpers -----------------------------------------------------

  private async snapshotTenants(sourceRegion: string): Promise<{
    tenantIds: string[]; excludedTenantIds: string[];
  }> {
    // The tenant home-region + multi-region flag live on tenants.metadata_json.
    const rows = await this.prisma.$queryRawUnsafe<{
      id: string;
      multi_region: boolean;
      pinned: boolean;
    }[]>(
      `SELECT id,
              COALESCE((metadata_json->>'multiRegion')::boolean, FALSE) AS multi_region,
              COALESCE((metadata_json->>'residencyPinned')::boolean, FALSE) AS pinned
         FROM tenants
        WHERE metadata_json->>'homeRegion' = $1`,
      sourceRegion,
    ).catch(() => []);
    const tenantIds: string[] = [];
    const excludedTenantIds: string[] = [];
    for (const r of rows) {
      if (r.pinned || !r.multi_region) excludedTenantIds.push(r.id);
      else tenantIds.push(r.id);
    }
    return { tenantIds, excludedTenantIds };
  }

  private async insertStep(
    planId: string,
    stepType: string,
    targetKind: string,
    targetId: string,
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO region_failover_steps
        (id, plan_id, step_type, target_kind, target_id)
       VALUES (gen_random_uuid(), $1::uuid, $2, $3, $4)`,
      planId, stepType, targetKind, targetId,
    );
  }
}

// ---------- Row mappers --------------------------------------------------

interface RawPlan {
  id: string; source_region: string; target_region: string;
  reason: string; trigger_source: 'MANUAL' | 'AUTO_PROPOSED';
  status: PlanStatus; services: string[];
  tenant_ids: string[]; excluded_tenant_ids: string[];
  proposed_by: string | null; proposed_at: Date;
  approved_by: string | null; approved_at: Date | null;
  started_at: Date | null; completed_at: Date | null;
  rolled_back_at: Date | null; notes: string | null;
}
function toPlan(r: RawPlan): FailoverPlan {
  return {
    id: r.id, sourceRegion: r.source_region, targetRegion: r.target_region,
    reason: r.reason, triggerSource: r.trigger_source,
    status: r.status, services: r.services ?? [],
    tenantIds: r.tenant_ids ?? [], excludedTenantIds: r.excluded_tenant_ids ?? [],
    proposedBy: r.proposed_by, proposedAt: r.proposed_at.toISOString(),
    approvedBy: r.approved_by,
    approvedAt: r.approved_at?.toISOString() ?? null,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    rolledBackAt: r.rolled_back_at?.toISOString() ?? null,
    notes: r.notes,
  };
}

interface RawStep {
  id: string; plan_id: string; step_type: string;
  target_kind: string; target_id: string;
  status: StepStatus;
  started_at: Date | null; completed_at: Date | null;
  error: string | null; created_at: Date;
}
function toStep(r: RawStep): FailoverStep {
  return {
    id: r.id, planId: r.plan_id, stepType: r.step_type,
    targetKind: r.target_kind, targetId: r.target_id,
    status: r.status,
    startedAt: r.started_at?.toISOString() ?? null,
    completedAt: r.completed_at?.toISOString() ?? null,
    error: r.error,
    createdAt: r.created_at.toISOString(),
  };
}
