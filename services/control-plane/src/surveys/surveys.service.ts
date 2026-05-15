// CSAT / NPS / CES surveys.
//
// Three flavors of survey baked into the platform — chosen because
// every B2B SaaS team eventually wants them, and bolting them on later
// always costs more than designing them in.
//
//   • CSAT — Customer Satisfaction. 1–5 scale, fires after resolution.
//   • NPS  — Net Promoter Score. 0–10, fires periodically.
//   • CES  — Customer Effort. 1–7, "how easy was it to get help?"
//
// Wire shape mirrors the dispatcher's send path: we mint a per-response
// token, build the message body with the recipient's contact data,
// enqueue via the messaging service, and persist a `survey_responses`
// row in PENDING. The recipient clicks the link → /v1/surveys/respond
// flips the row to RESPONDED.

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SurveyKind = 'CSAT' | 'NPS' | 'CES' | 'CUSTOM';
export type TriggerEvent =
  | 'conversation.resolved'
  | 'message.delivered'
  | 'agent.run.completed'
  | 'manual';

export interface SurveyDefinition {
  id: string;
  name: string;
  kind: SurveyKind;
  triggerEvent: TriggerEvent;
  cooldownDays: number;
  pinnedChannel: string | null;
  question: string;
  scaleLow: number;
  scaleHigh: number;
  scaleLowLabel: string;
  scaleHighLabel: string;
  followUp: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface SurveyResponseRow {
  id: string;
  surveyId: string;
  conversationId: string | null;
  contactId: string | null;
  score: number;
  comment: string | null;
  sentAt: string;
  respondedAt: string | null;
  channel: string;
}

const COOLDOWN_QUERY = `
  SELECT 1 FROM survey_responses
  WHERE project_id = $1::uuid
    AND contact_id = $2::uuid
    AND sent_at > now() - ($3 || ' days')::interval
  LIMIT 1
`;

@Injectable()
export class SurveysService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Definition CRUD --------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    name: string;
    kind: SurveyKind;
    triggerEvent?: TriggerEvent;
    cooldownDays?: number;
    pinnedChannel?: string;
    question?: string;
    followUp?: string;
  }): Promise<SurveyDefinition> {
    if (!input.name.trim()) throw new BadRequestException('name is required');

    const defaults = scaleDefaults(input.kind);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO survey_definitions
        (id, tenant_id, project_id, name, kind, trigger_event, cooldown_days,
         pinned_channel, question, scale_low, scale_high, scale_low_label, scale_high_label,
         follow_up)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.kind,
      input.triggerEvent ?? 'conversation.resolved',
      input.cooldownDays ?? 30,
      input.pinnedChannel ?? null,
      input.question ?? defaults.question,
      defaults.low,
      defaults.high,
      defaults.lowLabel,
      defaults.highLabel,
      input.followUp ?? defaults.followUp,
    );
    return this.get(input.tenantId, id);
  }

  async list(tenantId: string, projectId: string): Promise<SurveyDefinition[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawDef[]>(
      `SELECT * FROM survey_definitions
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY created_at DESC`,
      tenantId,
      projectId,
    );
    return rows.map(toDef);
  }

  async get(tenantId: string, id: string): Promise<SurveyDefinition> {
    const rows = await this.prisma.$queryRawUnsafe<RawDef[]>(
      `SELECT * FROM survey_definitions WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('survey not found');
    return toDef(rows[0]);
  }

  // ---------- Trigger (called by event subscribers) ----------------------
  //
  // The conversation service emits `conversation.resolved` events on
  // Kafka; a small consumer maps those events to survey triggers and
  // calls `tryFire()`. This service is the single place that decides
  // whether the survey actually goes out.

  async tryFire(input: {
    tenantId: string;
    projectId: string;
    triggerEvent: TriggerEvent;
    contactId: string;
    conversationId?: string;
  }): Promise<{ fired: SurveyResponseRow[] }> {
    const defs = await this.prisma.$queryRawUnsafe<RawDef[]>(
      `SELECT * FROM survey_definitions
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
         AND trigger_event = $3 AND enabled = TRUE`,
      input.tenantId,
      input.projectId,
      input.triggerEvent,
    );

    const fired: SurveyResponseRow[] = [];
    for (const d of defs) {
      // Cooldown check — don't survey the same contact too often.
      const recent = await this.prisma.$queryRawUnsafe<unknown[]>(
        COOLDOWN_QUERY,
        input.projectId,
        input.contactId,
        d.cooldown_days,
      );
      if (recent.length > 0) continue;

      const response = await this.send(input, toDef(d));
      fired.push(response);
    }
    return { fired };
  }

  private async send(
    ctx: { tenantId: string; projectId: string; contactId: string; conversationId?: string },
    def: SurveyDefinition,
  ): Promise<SurveyResponseRow> {
    const channel = def.pinnedChannel ?? (await this.preferredChannel(ctx.contactId)) ?? 'EMAIL';
    const id = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO survey_responses
        (id, survey_id, tenant_id, project_id, conversation_id, contact_id,
         score, sent_at, response_token, channel)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
               -1, now(), $7, $8)`,
      id,
      def.id,
      ctx.tenantId,
      ctx.projectId,
      ctx.conversationId ?? null,
      ctx.contactId,
      token,
      channel,
    );
    // The actual outbound delivery is handed to the message service in
    // production. Here we return the row; a downstream consumer reads
    // these PENDING responses and builds the channel-specific message.
    return this.toResponse(id);
  }

  // ---------- Public response endpoint -----------------------------------

  async respond(token: string, score: number, comment?: string): Promise<SurveyResponseRow> {
    const row = await this.prisma.$queryRawUnsafe<RawResp[]>(
      `SELECT * FROM survey_responses WHERE response_token = $1 LIMIT 1`,
      token,
    );
    if (!row[0]) throw new NotFoundException('invalid survey link');
    if (row[0].responded_at) {
      // Idempotent — accept the same score silently, reject changes.
      if (row[0].score !== score) {
        throw new BadRequestException('this survey has already been answered');
      }
      return toResponse(row[0]);
    }
    const def = await this.prisma.$queryRawUnsafe<RawDef[]>(
      `SELECT * FROM survey_definitions WHERE id = $1::uuid LIMIT 1`,
      row[0].survey_id,
    );
    if (!def[0]) throw new NotFoundException('survey definition gone');
    if (score < def[0].scale_low || score > def[0].scale_high) {
      throw new BadRequestException(
        `score must be between ${def[0].scale_low} and ${def[0].scale_high}`,
      );
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE survey_responses
       SET score = $1, comment = $2, responded_at = now()
       WHERE response_token = $3`,
      score,
      comment ?? null,
      token,
    );
    return this.toResponse(row[0].id);
  }

  // ---------- Roll-up (used by the dashboard analytics tile) -------------

  async rollup(
    tenantId: string,
    projectId: string,
    surveyId: string,
    days = 30,
  ): Promise<{ count: number; avg: number | null; nps: number | null; histogram: number[] }> {
    type Row = { score: number; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT score, COUNT(*) AS count
       FROM survey_responses
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid AND survey_id = $3::uuid
         AND responded_at IS NOT NULL
         AND sent_at > now() - ($4 || ' days')::interval
       GROUP BY score`,
      tenantId,
      projectId,
      surveyId,
      days,
    );
    const def = await this.get(tenantId, surveyId);
    const histogram = new Array<number>(def.scaleHigh - def.scaleLow + 1).fill(0);
    let sum = 0;
    let total = 0;
    for (const r of rows) {
      const c = Number(r.count);
      total += c;
      sum += r.score * c;
      const idx = r.score - def.scaleLow;
      if (idx >= 0 && idx < histogram.length) histogram[idx] = c;
    }
    const avg = total > 0 ? sum / total : null;
    let nps: number | null = null;
    if (def.kind === 'NPS' && total > 0) {
      const promoters = rows.filter((r) => r.score >= 9).reduce((a, b) => a + Number(b.count), 0);
      const detractors = rows.filter((r) => r.score <= 6).reduce((a, b) => a + Number(b.count), 0);
      nps = ((promoters - detractors) / total) * 100;
    }
    return { count: total, avg, nps, histogram };
  }

  // ---------- Internals ---------------------------------------------------

  private async preferredChannel(contactId: string): Promise<string | null> {
    // Most recent successful send wins. Cheaper than scoring engagement.
    type Row = { channel: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT channel FROM messages
       WHERE "contactId" = $1::uuid AND status IN ('DELIVERED','READ','CLICKED')
       ORDER BY "createdAt" DESC LIMIT 1`,
      contactId,
    );
    return rows[0]?.channel ?? null;
  }

  private async toResponse(id: string): Promise<SurveyResponseRow> {
    const rows = await this.prisma.$queryRawUnsafe<RawResp[]>(
      `SELECT * FROM survey_responses WHERE id = $1::uuid LIMIT 1`,
      id,
    );
    return toResponse(rows[0]);
  }
}

// ---------- Defaults + mapping ---------------------------------------------

function scaleDefaults(kind: SurveyKind): {
  question: string;
  low: number;
  high: number;
  lowLabel: string;
  highLabel: string;
  followUp: string;
} {
  switch (kind) {
    case 'CSAT':
      return {
        question: 'How satisfied were you with this conversation?',
        low: 1,
        high: 5,
        lowLabel: 'Very dissatisfied',
        highLabel: 'Very satisfied',
        followUp: 'Sorry to hear that — what could we do better?',
      };
    case 'NPS':
      return {
        question: 'How likely are you to recommend us to a friend or colleague?',
        low: 0,
        high: 10,
        lowLabel: 'Not at all likely',
        highLabel: 'Extremely likely',
        followUp: 'Thanks — what would change your answer?',
      };
    case 'CES':
      return {
        question: 'How easy was it to get the help you needed?',
        low: 1,
        high: 7,
        lowLabel: 'Very difficult',
        highLabel: 'Very easy',
        followUp: 'What slowed you down?',
      };
    case 'CUSTOM':
      return {
        question: 'How was your experience?',
        low: 1,
        high: 5,
        lowLabel: 'Poor',
        highLabel: 'Great',
        followUp: 'Tell us more.',
      };
  }
}

interface RawDef {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  kind: SurveyKind;
  trigger_event: TriggerEvent;
  cooldown_days: number;
  pinned_channel: string | null;
  question: string;
  scale_low: number;
  scale_high: number;
  scale_low_label: string;
  scale_high_label: string;
  follow_up: string | null;
  enabled: boolean;
  created_at: Date;
}

interface RawResp {
  id: string;
  survey_id: string;
  conversation_id: string | null;
  contact_id: string | null;
  score: number;
  comment: string | null;
  sent_at: Date;
  responded_at: Date | null;
  channel: string;
}

function toDef(r: RawDef): SurveyDefinition {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    triggerEvent: r.trigger_event,
    cooldownDays: r.cooldown_days,
    pinnedChannel: r.pinned_channel,
    question: r.question,
    scaleLow: r.scale_low,
    scaleHigh: r.scale_high,
    scaleLowLabel: r.scale_low_label,
    scaleHighLabel: r.scale_high_label,
    followUp: r.follow_up,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}

function toResponse(r: RawResp): SurveyResponseRow {
  return {
    id: r.id,
    surveyId: r.survey_id,
    conversationId: r.conversation_id,
    contactId: r.contact_id,
    score: r.score,
    comment: r.comment,
    sentAt: r.sent_at.toISOString(),
    respondedAt: r.responded_at?.toISOString() ?? null,
    channel: r.channel,
  };
}
