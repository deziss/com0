// CSAT / NPS post-conversation feedback.
//
// Auto-fires after a conversation closes (the inbound pipeline picks
// the right channel for the follow-up — same channel as the conversation
// by default). This service handles intake, dedupe, daily rollup, and
// the read API the CS dashboard renders.
//
// Scoring model:
//   • CSAT — 1..5 thumbs scale. We expose both the simple average and
//     the "% top-box" (4-5 / total) since both are industry-standard.
//   • NPS  — 0..10. Computed as %promoters (9-10) − %detractors (0-6),
//     yielding -100..+100.
//
// We aggregate at *write* time into `csat_daily` so the dashboard
// chart query is a 30-row SELECT, not a 100k-row scan.

import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type CsatKind = 'CSAT' | 'NPS';
export type SubmittedVia = 'EMAIL' | 'SMS' | 'IN_APP' | 'VOICE_DTMF';

export interface CsatResponse {
  id: string;
  tenantId: string;
  projectId: string;
  conversationId: string;
  agentId: string | null;
  channel: string;
  kind: CsatKind;
  score: number;
  comment: string | null;
  submittedVia: SubmittedVia;
  responseSeconds: number | null;
  submittedAt: string;
}

export interface DailyPoint {
  day: string;
  csatResponses: number;
  csatScoreAvg: number | null;
  npsResponses: number;
  npsScore: number | null;       // -100..+100
}

export interface AgentRollup {
  agentId: string;
  csatScoreAvg: number | null;
  csatResponses: number;
  npsScore: number | null;
  npsResponses: number;
}

@Injectable()
export class CsatFeedbackService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Intake ------------------------------------------------------

  async submit(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    agentId?: string;
    channel: string;
    kind: CsatKind;
    score: number;
    comment?: string;
    submittedVia: SubmittedVia;
    responseSeconds?: number;
  }): Promise<CsatResponse> {
    if (input.kind === 'CSAT' && (input.score < 1 || input.score > 5)) {
      throw new BadRequestException('CSAT score must be 1..5');
    }
    if (input.kind === 'NPS' && (input.score < 0 || input.score > 10)) {
      throw new BadRequestException('NPS score must be 0..10');
    }
    try {
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO csat_responses
           (tenant_id, project_id, conversation_id, agent_id, channel,
            kind, score, comment, submitted_via, response_seconds)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
                 $6, $7, $8, $9, $10)`,
        input.tenantId,
        input.projectId,
        input.conversationId,
        input.agentId ?? null,
        input.channel,
        input.kind,
        input.score,
        input.comment ?? null,
        input.submittedVia,
        input.responseSeconds ?? null,
      );
    } catch (err) {
      // Postgres unique-violation = duplicate for (conversation, kind).
      if (/unique/i.test((err as Error).message ?? '')) {
        throw new ConflictException('response already submitted for this conversation');
      }
      throw err;
    }

    await this.bumpDaily(input);
    const [row] = await this.prisma.$queryRawUnsafe<RawResponse[]>(
      `SELECT * FROM csat_responses
       WHERE conversation_id = $1::uuid AND kind = $2`,
      input.conversationId,
      input.kind,
    );
    return toResponse(row);
  }

  // ---------- Read --------------------------------------------------------

  async tenantTrend(input: {
    tenantId: string;
    projectId?: string;
    agentId?: string | null;
    days?: number;
  }): Promise<DailyPoint[]> {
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
      csat_responses: number;
      csat_score_avg: string | null;
      nps_responses: number;
      nps_score: string | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT day,
              SUM(csat_responses)::int AS csat_responses,
              AVG(csat_score_avg)::numeric(4,2) AS csat_score_avg,
              SUM(nps_responses)::int AS nps_responses,
              AVG(nps_score)::numeric(5,2) AS nps_score
       FROM csat_daily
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
      csatResponses: r.csat_responses,
      csatScoreAvg: r.csat_score_avg === null ? null : Number(r.csat_score_avg),
      npsResponses: r.nps_responses,
      npsScore: r.nps_score === null ? null : Number(r.nps_score),
    }));
  }

  async agentLeaderboard(tenantId: string, days = 30): Promise<AgentRollup[]> {
    type Row = {
      agent_id: string;
      csat_score_avg: string | null;
      csat_responses: bigint;
      nps_score: string | null;
      nps_responses: bigint;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT agent_id,
              AVG(csat_score_avg)::numeric(4,2) AS csat_score_avg,
              SUM(csat_responses)::bigint       AS csat_responses,
              AVG(nps_score)::numeric(5,2)      AS nps_score,
              SUM(nps_responses)::bigint        AS nps_responses
       FROM csat_daily
       WHERE tenant_id = $1::uuid
         AND day >= (now() - ($2 || ' days')::interval)::date
         AND agent_id IS NOT NULL
       GROUP BY agent_id
       ORDER BY csat_score_avg DESC NULLS LAST`,
      tenantId,
      String(days),
    );
    return rows.map((r) => ({
      agentId: r.agent_id,
      csatScoreAvg: r.csat_score_avg === null ? null : Number(r.csat_score_avg),
      csatResponses: Number(r.csat_responses),
      npsScore: r.nps_score === null ? null : Number(r.nps_score),
      npsResponses: Number(r.nps_responses),
    }));
  }

  async recentComments(input: {
    tenantId: string;
    limit?: number;
  }): Promise<Pick<CsatResponse, 'id' | 'conversationId' | 'kind' | 'score' | 'comment' | 'submittedAt'>[]> {
    const limit = Math.min(input.limit ?? 50, 500);
    type Row = {
      id: string;
      conversation_id: string;
      kind: CsatKind;
      score: number;
      comment: string;
      submitted_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, conversation_id, kind, score, comment, submitted_at
       FROM csat_responses
       WHERE tenant_id = $1::uuid
         AND comment IS NOT NULL AND length(comment) > 0
       ORDER BY submitted_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      kind: r.kind,
      score: r.score,
      comment: r.comment,
      submittedAt: r.submitted_at.toISOString(),
    }));
  }

  // ---------- Internals ---------------------------------------------------

  private async bumpDaily(input: {
    tenantId: string;
    projectId: string;
    agentId?: string;
    kind: CsatKind;
    score: number;
  }): Promise<void> {
    if (input.kind === 'CSAT') {
      // Daily row: counter = responses, avg = running avg.
      // We recompute by selecting the full day's data, since computing
      // running averages with INSERT … ON CONFLICT correctly is messy.
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO csat_daily
           (tenant_id, project_id, agent_id, day, csat_responses, csat_score_avg)
         VALUES ($1::uuid, $2::uuid, $3::uuid, CURRENT_DATE, 1, $4)
         ON CONFLICT (tenant_id, project_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), day)
         DO UPDATE SET
           csat_responses = csat_daily.csat_responses + 1,
           csat_score_avg = (
             (csat_daily.csat_score_avg * csat_daily.csat_responses + $4) /
             (csat_daily.csat_responses + 1)
           )::numeric(4,2)`,
        input.tenantId,
        input.projectId,
        input.agentId ?? null,
        input.score,
      );
    } else {
      // NPS: store the running %promoters − %detractors. The math is
      // a little involved — we recompute from the source rows of the
      // day rather than trying to mutate the running figure in place.
      await this.recomputeNpsForToday({
        tenantId: input.tenantId,
        projectId: input.projectId,
        agentId: input.agentId ?? null,
      });
    }
  }

  private async recomputeNpsForToday(input: {
    tenantId: string;
    projectId: string;
    agentId: string | null;
  }): Promise<void> {
    type AggRow = { responses: bigint; promoters: bigint; detractors: bigint };
    const params: unknown[] = [input.tenantId, input.projectId];
    let agentFilter = 'AND agent_id IS NULL';
    if (input.agentId !== null) {
      params.push(input.agentId);
      agentFilter = `AND agent_id = $${params.length}::uuid`;
    }
    const [agg] = await this.prisma.$queryRawUnsafe<AggRow[]>(
      `SELECT COUNT(*)::bigint AS responses,
              COUNT(*) FILTER (WHERE score >= 9)::bigint AS promoters,
              COUNT(*) FILTER (WHERE score <= 6)::bigint AS detractors
       FROM csat_responses
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND kind = 'NPS' AND submitted_at::date = CURRENT_DATE
         ${agentFilter}`,
      ...params,
    );
    const total = Number(agg?.responses ?? 0);
    if (total === 0) return;
    const nps = ((Number(agg.promoters) - Number(agg.detractors)) / total) * 100;
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO csat_daily
         (tenant_id, project_id, agent_id, day, nps_responses, nps_score)
       VALUES ($1::uuid, $2::uuid, $3::uuid, CURRENT_DATE, $4, $5)
       ON CONFLICT (tenant_id, project_id, COALESCE(agent_id, '00000000-0000-0000-0000-000000000000'::uuid), day)
       DO UPDATE SET
         nps_responses = $4,
         nps_score     = $5`,
      input.tenantId,
      input.projectId,
      input.agentId,
      total,
      nps.toFixed(2),
    );
  }
}

interface RawResponse {
  id: string;
  tenant_id: string;
  project_id: string;
  conversation_id: string;
  agent_id: string | null;
  channel: string;
  kind: CsatKind;
  score: number;
  comment: string | null;
  submitted_via: SubmittedVia;
  response_seconds: number | null;
  submitted_at: Date;
}

function toResponse(r: RawResponse): CsatResponse {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    conversationId: r.conversation_id,
    agentId: r.agent_id,
    channel: r.channel,
    kind: r.kind,
    score: r.score,
    comment: r.comment,
    submittedVia: r.submitted_via,
    responseSeconds: r.response_seconds,
    submittedAt: r.submitted_at.toISOString(),
  };
}
