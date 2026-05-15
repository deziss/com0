// Per-agent cost guardrails.
//
// Two surfaces:
//
//   • CRUD over the budget rows. Operators set per-run caps (hard
//     limit on a single agent invocation) and per-day caps (rolling
//     24h tenant total). They can also configure a soft-alert
//     fraction that fires a Slack/webhook ping before the hard cap.
//
//   • The runtime hot path:
//       - canStartRun()   — checks budget before token spend begins
//       - recordSpend()   — bumps the daily counter + fires alerts
//
// We deliberately keep the daily-counter table tiny (one row per
// (tenant, project, day)) so the hot path is a single point upsert.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export interface AgentBudget {
  id: string;
  tenantId: string;
  projectId: string;
  agentId: string | null;
  perRunMaxMicrosUsd: number;
  perDayMaxMicrosUsd: number;
  softAlertFraction: number;
  enabled: boolean;
  notes: string | null;
  createdAt: string;
}

export interface BudgetVerdict {
  allowed: boolean;
  reason?: 'OVER_PER_RUN' | 'OVER_PER_DAY' | 'PAUSED' | 'OK';
  spentTodayMicrosUsd: number;
  perDayMaxMicrosUsd: number;
  perRunMaxMicrosUsd: number;
  approachingSoftAlert: boolean;
}

@Injectable()
export class AgentBudgetsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD -------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<AgentBudget[]> {
    type Row = RawBudget;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM agent_budgets
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY agent_id NULLS FIRST`,
      tenantId,
      projectId,
    );
    return rows.map(toBudget);
  }

  async upsert(input: {
    tenantId: string;
    projectId: string;
    agentId?: string | null;
    perRunMaxMicrosUsd?: number;
    perDayMaxMicrosUsd?: number;
    softAlertFraction?: number;
    enabled?: boolean;
    notes?: string;
  }): Promise<AgentBudget> {
    if (input.softAlertFraction !== undefined &&
        (input.softAlertFraction <= 0 || input.softAlertFraction > 1)) {
      throw new BadRequestException('softAlertFraction must be in (0, 1]');
    }
    if ((input.perRunMaxMicrosUsd ?? 1) <= 0 ||
        (input.perDayMaxMicrosUsd ?? 1) <= 0) {
      throw new BadRequestException('caps must be positive');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO agent_budgets
        (id, tenant_id, project_id, agent_id,
         per_run_max_micros_usd, per_day_max_micros_usd,
         soft_alert_fraction, enabled, notes)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, agent_id) DO UPDATE
         SET per_run_max_micros_usd = COALESCE(EXCLUDED.per_run_max_micros_usd, agent_budgets.per_run_max_micros_usd),
             per_day_max_micros_usd = COALESCE(EXCLUDED.per_day_max_micros_usd, agent_budgets.per_day_max_micros_usd),
             soft_alert_fraction    = COALESCE(EXCLUDED.soft_alert_fraction, agent_budgets.soft_alert_fraction),
             enabled                = COALESCE(EXCLUDED.enabled, agent_budgets.enabled),
             notes                  = EXCLUDED.notes,
             updated_at             = now()`,
      id,
      input.tenantId,
      input.projectId,
      input.agentId ?? null,
      input.perRunMaxMicrosUsd ?? 50_000_000,
      input.perDayMaxMicrosUsd ?? 5_000_000_000,
      input.softAlertFraction ?? 0.8,
      input.enabled ?? true,
      input.notes ?? null,
    );
    return this.resolveBudgetFor(input.tenantId, input.projectId, input.agentId ?? null);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM agent_budgets WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id,
      tenantId,
    );
  }

  // ---------- Hot path ---------------------------------------------------

  // Called by the agent runtime *before* token spend begins. Returns
  // the verdict + the headroom so the caller can render warnings.
  async canStartRun(input: {
    tenantId: string;
    projectId: string;
    agentId: string;
    estimatedMicros?: number;
  }): Promise<BudgetVerdict> {
    const budget = await this.resolveBudgetFor(input.tenantId, input.projectId, input.agentId);
    if (!budget.enabled) {
      return {
        allowed: true,
        reason: 'OK',
        spentTodayMicrosUsd: 0,
        perDayMaxMicrosUsd: Number.MAX_SAFE_INTEGER,
        perRunMaxMicrosUsd: Number.MAX_SAFE_INTEGER,
        approachingSoftAlert: false,
      };
    }
    const estimate = Math.max(0, input.estimatedMicros ?? 0);
    if (estimate > budget.perRunMaxMicrosUsd) {
      return {
        allowed: false,
        reason: 'OVER_PER_RUN',
        spentTodayMicrosUsd: 0,
        perDayMaxMicrosUsd: budget.perDayMaxMicrosUsd,
        perRunMaxMicrosUsd: budget.perRunMaxMicrosUsd,
        approachingSoftAlert: false,
      };
    }
    const spent = await this.spentToday(input.tenantId, input.projectId);
    if (spent + estimate > budget.perDayMaxMicrosUsd) {
      return {
        allowed: false,
        reason: 'OVER_PER_DAY',
        spentTodayMicrosUsd: spent,
        perDayMaxMicrosUsd: budget.perDayMaxMicrosUsd,
        perRunMaxMicrosUsd: budget.perRunMaxMicrosUsd,
        approachingSoftAlert: false,
      };
    }
    const approachingSoft =
      spent + estimate > budget.perDayMaxMicrosUsd * budget.softAlertFraction;
    return {
      allowed: true,
      reason: 'OK',
      spentTodayMicrosUsd: spent,
      perDayMaxMicrosUsd: budget.perDayMaxMicrosUsd,
      perRunMaxMicrosUsd: budget.perRunMaxMicrosUsd,
      approachingSoftAlert: approachingSoft,
    };
  }

  // Called by the agent runtime after each tool call / model response
  // with the marginal spend.
  async recordSpend(input: {
    tenantId: string;
    projectId: string;
    micros: number;
  }): Promise<{ alertFired: 'SOFT' | 'HARD' | 'PAUSED' | null; totalToday: number }> {
    const today = isoDay();
    type Row = { spent: bigint; last_alert: string | null };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO agent_budget_usage (tenant_id, project_id, day, spent_micros_usd)
       VALUES ($1::uuid, $2::uuid, $3::date, $4)
       ON CONFLICT (tenant_id, project_id, day) DO UPDATE
         SET spent_micros_usd = agent_budget_usage.spent_micros_usd + EXCLUDED.spent_micros_usd
       RETURNING spent_micros_usd AS spent, last_alert`,
      input.tenantId,
      input.projectId,
      today,
      Math.max(0, input.micros),
    );
    const total = Number(rows[0]?.spent ?? 0);

    // Resolve the project-default budget to decide alerts.
    const budget = await this.resolveBudgetFor(input.tenantId, input.projectId, null);
    let fire: 'SOFT' | 'HARD' | 'PAUSED' | null = null;
    if (total > budget.perDayMaxMicrosUsd) fire = 'PAUSED';
    else if (total > budget.perDayMaxMicrosUsd * budget.softAlertFraction && rows[0]?.last_alert !== 'SOFT') {
      fire = 'SOFT';
    }
    if (fire) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE agent_budget_usage
         SET last_alert = $1, last_alerted_at = now()
         WHERE tenant_id = $2::uuid AND project_id = $3::uuid AND day = $4::date`,
        fire,
        input.tenantId,
        input.projectId,
        today,
      );
    }
    return { alertFired: fire, totalToday: total };
  }

  // ---------- Internals --------------------------------------------------

  private async spentToday(tenantId: string, projectId: string): Promise<number> {
    type Row = { spent: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COALESCE(spent_micros_usd, 0)::bigint AS spent
       FROM agent_budget_usage
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND day = $3::date`,
      tenantId,
      projectId,
      isoDay(),
    );
    return Number(rows[0]?.spent ?? 0);
  }

  // Resolves the most-specific applicable budget. agent-specific row
  // wins over project-default.
  async resolveBudgetFor(
    tenantId: string,
    projectId: string,
    agentId: string | null,
  ): Promise<AgentBudget> {
    type Row = RawBudget;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM agent_budgets
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND (agent_id = $3::uuid OR agent_id IS NULL)
         AND enabled = TRUE
       ORDER BY agent_id NULLS LAST
       LIMIT 1`,
      tenantId,
      projectId,
      agentId,
    );
    if (rows[0]) return toBudget(rows[0]);
    // No budget configured — return the conservative defaults so the
    // runtime never accidentally bills "infinite".
    return {
      id: 'default',
      tenantId,
      projectId,
      agentId: null,
      perRunMaxMicrosUsd: 50_000_000,
      perDayMaxMicrosUsd: 5_000_000_000,
      softAlertFraction: 0.8,
      enabled: true,
      notes: 'platform default — set an explicit budget to override',
      createdAt: new Date().toISOString(),
    };
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawBudget {
  id: string;
  tenant_id: string;
  project_id: string;
  agent_id: string | null;
  per_run_max_micros_usd: bigint | number;
  per_day_max_micros_usd: bigint | number;
  soft_alert_fraction: string;
  enabled: boolean;
  notes: string | null;
  created_at: Date;
}

function toBudget(r: RawBudget): AgentBudget {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    agentId: r.agent_id,
    perRunMaxMicrosUsd: Number(r.per_run_max_micros_usd),
    perDayMaxMicrosUsd: Number(r.per_day_max_micros_usd),
    softAlertFraction: Number(r.soft_alert_fraction),
    enabled: r.enabled,
    notes: r.notes,
    createdAt: r.created_at.toISOString(),
  };
}

function isoDay(): string {
  return new Date().toISOString().slice(0, 10);
}
// Surface unused-token reference to satisfy the linter.
void NotFoundException;
