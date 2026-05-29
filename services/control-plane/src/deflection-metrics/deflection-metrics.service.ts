// Deflection metrics — what % of conversations the AI resolves alone.
//
// The headline number every leadership stakeholder cares about. Every
// terminal conversation gets one row in `deflection_events`; a nightly
// rollup populates `deflection_daily` so the dashboard chart query
// doesn't scan millions of events.
//
// The agent runtime calls `record()` when a conversation reaches a
// terminal state — AUTO_RESOLVED, HANDED_OFF, ABANDONED, or
// NOT_HANDLED. We dedupe by conversation_id (unique constraint) so a
// retry of the runtime can't double-count. The rollup is idempotent
// via INSERT … ON CONFLICT DO UPDATE so re-running for a day fixes
// rather than duplicates.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type DeflectionOutcome =
  | 'AUTO_RESOLVED'
  | 'HANDED_OFF'
  | 'ABANDONED'
  | 'NOT_HANDLED';

export type HandoffReason = 'LOW_CONFIDENCE' | 'USER_REQUEST' | 'GUARDRAIL' | 'TIMEOUT';

export interface DeflectionRollup {
  day: string;
  autoResolved: number;
  handedOff: number;
  abandoned: number;
  totalHandled: number;
  deflectionRate: number;       // autoResolved / totalHandled (0..1)
  costCents: number;
  avgHandleTimeMs: number | null;
}

@Injectable()
export class DeflectionMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Intake ------------------------------------------------------

  async record(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    agentId?: string | null;
    channel: string;
    outcome: DeflectionOutcome;
    handoffReason?: HandoffReason;
    handleTimeMs?: number;
    agentTurns?: number;
    costCents?: number;
    terminalMessageId?: string;
  }): Promise<{ recorded: boolean }> {
    // Dedupe by conversation — the runtime's retry-on-failure shouldn't
    // double-count. ON CONFLICT DO NOTHING returns rows-affected = 0
    // so we can tell the caller whether they were first.
    const result = await this.prisma.$executeRawUnsafe(
      `INSERT INTO deflection_events
         (tenant_id, project_id, conversation_id, agent_id, channel, outcome,
          handoff_reason, handle_time_ms, agent_turns, cost_cents, terminal_message_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11::uuid)
       ON CONFLICT (conversation_id) DO NOTHING`,
      input.tenantId,
      input.projectId,
      input.conversationId,
      input.agentId ?? null,
      input.channel,
      input.outcome,
      input.handoffReason ?? null,
      input.handleTimeMs ?? null,
      input.agentTurns ?? 0,
      input.costCents ?? 0,
      input.terminalMessageId ?? null,
    );
    return { recorded: result > 0 };
  }

  // ---------- Rollup worker -----------------------------------------------

  // Nightly worker — rolls up yesterday's events into the daily bucket.
  // Idempotent (ON CONFLICT DO UPDATE) so re-running fixes a bad batch.
  async rollupDay(day: string): Promise<{ rowsWritten: number }> {
    const date = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) {
      throw new Error('day must be YYYY-MM-DD');
    }
    const rowsWritten = await this.prisma.$executeRawUnsafe(
      `INSERT INTO deflection_daily
         (tenant_id, project_id, agent_id, day,
          auto_resolved, handed_off, abandoned, total_handled,
          cost_cents, avg_handle_time_ms)
       SELECT
         tenant_id, project_id, agent_id, ($1::date) AS day,
         SUM((outcome = 'AUTO_RESOLVED')::int)::int AS auto_resolved,
         SUM((outcome = 'HANDED_OFF')::int)::int   AS handed_off,
         SUM((outcome = 'ABANDONED')::int)::int    AS abandoned,
         SUM((outcome <> 'NOT_HANDLED')::int)::int AS total_handled,
         SUM(cost_cents)::int                       AS cost_cents,
         AVG(handle_time_ms)::int                   AS avg_handle_time_ms
       FROM deflection_events
       WHERE recorded_at >= $1::date AND recorded_at < ($1::date + INTERVAL '1 day')
       GROUP BY tenant_id, project_id, agent_id
       ON CONFLICT (tenant_id, project_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), day)
       DO UPDATE SET
         auto_resolved = EXCLUDED.auto_resolved,
         handed_off    = EXCLUDED.handed_off,
         abandoned     = EXCLUDED.abandoned,
         total_handled = EXCLUDED.total_handled,
         cost_cents    = EXCLUDED.cost_cents,
         avg_handle_time_ms = EXCLUDED.avg_handle_time_ms`,
      date,
    );
    return { rowsWritten };
  }

  // ---------- Read --------------------------------------------------------

  async tenantTrend(input: {
    tenantId: string;
    projectId?: string;
    agentId?: string | null;
    days?: number;
  }): Promise<DeflectionRollup[]> {
    const days = input.days ?? 30;
    const params: unknown[] = [input.tenantId, String(days)];
    let projectFilter = '';
    if (input.projectId) {
      params.push(input.projectId);
      projectFilter = `AND project_id = $${params.length}::uuid`;
    }
    let agentFilter = '';
    if (input.agentId !== undefined) {
      if (input.agentId === null) {
        agentFilter = 'AND agent_id IS NULL';
      } else {
        params.push(input.agentId);
        agentFilter = `AND agent_id = $${params.length}::uuid`;
      }
    }
    type Row = {
      day: Date;
      auto_resolved: number;
      handed_off: number;
      abandoned: number;
      total_handled: number;
      cost_cents: number;
      avg_handle_time_ms: number | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT day,
              SUM(auto_resolved)::int AS auto_resolved,
              SUM(handed_off)::int    AS handed_off,
              SUM(abandoned)::int     AS abandoned,
              SUM(total_handled)::int AS total_handled,
              SUM(cost_cents)::int    AS cost_cents,
              AVG(avg_handle_time_ms)::int AS avg_handle_time_ms
       FROM deflection_daily
       WHERE tenant_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
         ${projectFilter}
         ${agentFilter}
       GROUP BY day
       ORDER BY day ASC`,
      ...params,
    );
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      autoResolved: r.auto_resolved,
      handedOff: r.handed_off,
      abandoned: r.abandoned,
      totalHandled: r.total_handled,
      deflectionRate: r.total_handled === 0 ? 0 : r.auto_resolved / r.total_handled,
      costCents: r.cost_cents,
      avgHandleTimeMs: r.avg_handle_time_ms,
    }));
  }

  async leaderboard(tenantId: string, days = 30): Promise<{
    agentId: string;
    deflectionRate: number;
    autoResolved: number;
    handedOff: number;
    abandoned: number;
    totalHandled: number;
  }[]> {
    type Row = {
      agent_id: string;
      auto_resolved: number;
      handed_off: number;
      abandoned: number;
      total_handled: number;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT agent_id,
              SUM(auto_resolved)::int AS auto_resolved,
              SUM(handed_off)::int    AS handed_off,
              SUM(abandoned)::int     AS abandoned,
              SUM(total_handled)::int AS total_handled
       FROM deflection_daily
       WHERE tenant_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
         AND agent_id IS NOT NULL
       GROUP BY agent_id
       ORDER BY (SUM(auto_resolved)::float / GREATEST(SUM(total_handled), 1)) DESC`,
      tenantId,
      String(days),
    );
    return rows.map((r) => ({
      agentId: r.agent_id,
      autoResolved: r.auto_resolved,
      handedOff: r.handed_off,
      abandoned: r.abandoned,
      totalHandled: r.total_handled,
      deflectionRate: r.total_handled === 0 ? 0 : r.auto_resolved / r.total_handled,
    }));
  }

  async handoffReasons(tenantId: string, days = 30): Promise<{ reason: string; count: number }[]> {
    type Row = { handoff_reason: HandoffReason | null; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT handoff_reason, COUNT(*)::bigint AS count
       FROM deflection_events
       WHERE tenant_id = $1::uuid
         AND outcome = 'HANDED_OFF'
         AND recorded_at >= now() - ($2 || ' days')::interval
       GROUP BY handoff_reason
       ORDER BY COUNT(*) DESC`,
      tenantId,
      String(days),
    );
    return rows.map((r) => ({
      reason: r.handoff_reason ?? 'UNKNOWN',
      count: Number(r.count),
    }));
  }
}
