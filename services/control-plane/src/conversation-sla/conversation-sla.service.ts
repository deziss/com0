import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type SlaType = 'FIRST_RESPONSE' | 'NEXT_RESPONSE' | 'RESOLUTION';
export type DeadlineStatus = 'PENDING' | 'MET' | 'BREACHED' | 'PAUSED' | 'CANCELLED';

interface CreatePolicyInput {
  tenantId: string;
  projectId: string;
  name: string;
  priority?: string;
  channel?: string;
  firstResponseMinutes?: number;
  nextResponseMinutes?: number;
  resolutionHours?: number;
  businessHoursOnly?: boolean;
  businessHoursJson?: Record<string, unknown>;
}

interface SetDeadlineInput {
  conversationId: string;
  tenantId: string;
  policyId: string;
  slaType: SlaType;
  dueAt: string;
}

interface Row { [key: string]: unknown }

@Injectable()
export class ConversationSlaService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Policies -----------------------------------------------------

  listPolicies(tenantId: string, projectId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM conversation_sla_policies
       WHERE tenant_id = $1 AND project_id = $2 AND enabled = TRUE
       ORDER BY priority, channel NULLS LAST`,
      tenantId, projectId,
    );
  }

  async getPolicy(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM conversation_sla_policies WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('SLA policy not found');
    return rows[0];
  }

  async createPolicy(input: CreatePolicyInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO conversation_sla_policies
         (tenant_id, project_id, name, priority, channel,
          first_response_minutes, next_response_minutes, resolution_hours,
          business_hours_only, business_hours_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.name,
      input.priority ?? 'DEFAULT',
      input.channel ?? null,
      input.firstResponseMinutes ?? null,
      input.nextResponseMinutes ?? null,
      input.resolutionHours ?? null,
      input.businessHoursOnly ?? false,
      JSON.stringify(input.businessHoursJson ?? {}),
    );
    return rows[0];
  }

  async setEnabled(id: string, tenantId: string, enabled: boolean) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE conversation_sla_policies SET enabled = $1, updated_at = now()
       WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      enabled, id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Policy not found');
    return rows[0];
  }

  async addEscalation(policyId: string, tenantId: string, input: {
    slaType: SlaType;
    warnMinutesBefore: number;
    actions: string[];
    reassignToTeamId?: string;
    autoReplyTemplateId?: string;
    webhookId?: string;
    onBreach?: boolean;
  }) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO conversation_sla_escalations
         (policy_id, sla_type, warn_minutes_before, actions,
          reassign_to_team_id, auto_reply_template_id, webhook_id, on_breach)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      policyId,
      input.slaType,
      input.warnMinutesBefore,
      input.actions,
      input.reassignToTeamId ?? null,
      input.autoReplyTemplateId ?? null,
      input.webhookId ?? null,
      input.onBreach ?? true,
    );
    return rows[0];
  }

  listEscalations(policyId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM conversation_sla_escalations WHERE policy_id = $1`,
      policyId,
    );
  }

  // ---------- Deadlines (set by conversation engine) -----------------------

  async setDeadlines(input: SetDeadlineInput[]) {
    for (const d of input) {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO conversation_sla_deadlines
           (conversation_id, tenant_id, policy_id, sla_type, due_at)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING`,
        d.conversationId, d.tenantId, d.policyId, d.slaType, d.dueAt,
      );
    }
  }

  async resolveDeadline(deadlineId: string, outcome: 'MET' | 'CANCELLED') {
    await this.prisma.$executeRawUnsafe(
      `UPDATE conversation_sla_deadlines
       SET status = $1, resolved_at = now()
       WHERE id = $2 AND status = 'PENDING'`,
      outcome, deadlineId,
    );
  }

  listDeadlines(conversationId: string) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT d.*, p.name AS policy_name
       FROM conversation_sla_deadlines d
       JOIN conversation_sla_policies p ON p.id = d.policy_id
       WHERE d.conversation_id = $1
       ORDER BY d.due_at`,
      conversationId,
    );
  }

  // ---------- Breach processing (cron-callable) ----------------------------

  async sweepDeadlines(): Promise<{ checked: number; breached: number; escalated: number }> {
    const overdue = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT d.*, c.tenant_id AS t_id
       FROM conversation_sla_deadlines d
       JOIN conversation_sla_policies c ON c.id = d.policy_id
       WHERE d.status = 'PENDING' AND d.due_at <= now()
       LIMIT 200`,
    );

    let breached = 0;
    for (const d of overdue) {
      const overdueSec = Date.now() - new Date(d['due_at'] as string).getTime();
      await this.prisma.$executeRawUnsafe(
        `UPDATE conversation_sla_deadlines SET status = 'BREACHED', resolved_at = now()
         WHERE id = $1`,
        d['id'],
      );
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO conversation_sla_breaches
           (deadline_id, conversation_id, tenant_id, policy_id, sla_type, overdue_ms)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        d['id'], d['conversation_id'], d['tenant_id'], d['policy_id'],
        d['sla_type'], overdueSec,
      );
      breached++;
    }

    // Warn escalations: fire for deadlines within warn_minutes_before
    const upcoming = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT d.id AS deadline_id, d.conversation_id, d.policy_id, d.sla_type,
              e.id AS escalation_id, e.actions, e.warn_minutes_before
       FROM conversation_sla_deadlines d
       JOIN conversation_sla_escalations e ON e.policy_id = d.policy_id
         AND e.sla_type = d.sla_type AND e.on_breach = FALSE
       WHERE d.status = 'PENDING'
         AND d.due_at <= now() + (e.warn_minutes_before || ' minutes')::interval
         AND d.due_at > now()
       LIMIT 100`,
    );

    // In production: enqueue escalation actions (webhook, notify, reassign).
    // Here we just count them; the actual dispatch would happen via a job queue.
    return { checked: overdue.length, breached, escalated: upcoming.length };
  }

  // ---------- Breach reports -----------------------------------------------

  listBreaches(tenantId: string, opts: {
    projectId?: string;
    slaType?: SlaType;
    from?: string;
    to?: string;
    limit?: number;
  } = {}) {
    const wheres = [`b.tenant_id = $1`];
    const params: unknown[] = [tenantId];
    let i = 2;
    if (opts.slaType) { wheres.push(`b.sla_type = $${i++}`); params.push(opts.slaType); }
    if (opts.from) { wheres.push(`b.breached_at >= $${i++}`); params.push(opts.from); }
    if (opts.to) { wheres.push(`b.breached_at < $${i++}`); params.push(opts.to); }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT b.*, p.name AS policy_name, p.priority
       FROM conversation_sla_breaches b
       JOIN conversation_sla_policies p ON p.id = b.policy_id
       WHERE ${wheres.join(' AND ')}
       ORDER BY b.breached_at DESC LIMIT $${i}`,
      ...params, opts.limit ?? 100,
    );
  }

  slaComplianceStats(tenantId: string, projectId: string, days = 30) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT
         d.sla_type,
         COUNT(*) FILTER (WHERE d.status = 'MET')::int AS met,
         COUNT(*) FILTER (WHERE d.status = 'BREACHED')::int AS breached,
         COUNT(*) FILTER (WHERE d.status = 'PENDING')::int AS pending,
         ROUND(
           COUNT(*) FILTER (WHERE d.status = 'MET')::numeric /
           NULLIF(COUNT(*) FILTER (WHERE d.status IN ('MET','BREACHED')), 0) * 100,
           2
         ) AS compliance_pct
       FROM conversation_sla_deadlines d
       JOIN conversation_sla_policies p ON p.id = d.policy_id
       WHERE d.tenant_id = $1
         AND p.project_id = $2
         AND d.created_at >= now() - ($3 || ' days')::interval
       GROUP BY d.sla_type`,
      tenantId, projectId, days,
    );
  }
}
