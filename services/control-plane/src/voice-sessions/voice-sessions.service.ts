import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  INITIATED:    ['RINGING', 'FAILED', 'CANCELLED'],
  RINGING:      ['IN_PROGRESS', 'BUSY', 'NO_ANSWER', 'FAILED', 'CANCELLED'],
  IN_PROGRESS:  ['ON_HOLD', 'COMPLETED', 'FAILED'],
  ON_HOLD:      ['IN_PROGRESS', 'COMPLETED', 'FAILED'],
  COMPLETED:    [],
  FAILED:       [],
  BUSY:         [],
  NO_ANSWER:    [],
  CANCELLED:    [],
};

@Injectable()
export class VoiceSessionsService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Sessions ──────────────────────────────────────────────────────────────

  async create(projectId: string, tenantId: string, input: {
    callSid: string; direction: 'INBOUND' | 'OUTBOUND'; provider: string;
    fromNumber: string; toNumber: string; senderId?: string; ivrFlowId?: string;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO voice_sessions
         (project_id, tenant_id, call_sid, direction, provider,
          from_number, to_number, sender_id, ivr_flow_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      projectId, tenantId, input.callSid, input.direction, input.provider,
      input.fromNumber, input.toNumber, input.senderId ?? null, input.ivrFlowId ?? null,
    );
    return row;
  }

  async getByCallSid(callSid: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM voice_sessions WHERE call_sid = $1`, callSid,
    );
    if (!row) throw new NotFoundException(`Voice session not found: ${callSid}`);
    return row;
  }

  async listSessions(projectId: string, opts: {
    status?: string; from?: Date; to?: Date; limit?: number; offset?: number;
  } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, call_sid, direction, provider, from_number, to_number,
              status, answered_at, ended_at, duration_sec, recording_status,
              transcription_status, created_at
         FROM voice_sessions
        WHERE project_id = $1
          AND ($2::text IS NULL OR status = $2)
          AND ($3::timestamptz IS NULL OR created_at >= $3)
          AND ($4::timestamptz IS NULL OR created_at <= $4)
        ORDER BY created_at DESC
        LIMIT $5 OFFSET $6`,
      projectId, opts.status ?? null,
      opts.from ?? null, opts.to ?? null,
      opts.limit ?? 50, opts.offset ?? 0,
    );
  }

  async transition(callSid: string, newStatus: string, extra: {
    answeredAt?: Date; endedAt?: Date; durationSec?: number;
    hangupCause?: string; recordingSid?: string; recordingUrl?: string;
  } = {}) {
    const session = await this.getByCallSid(callSid);
    if (!ALLOWED_TRANSITIONS[session.status]?.includes(newStatus)) {
      throw new BadRequestException(
        `Cannot transition voice session from ${session.status} to ${newStatus}`,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE voice_sessions
          SET status           = $2,
              answered_at      = COALESCE($3, answered_at),
              ended_at         = COALESCE($4, ended_at),
              duration_sec     = COALESCE($5, duration_sec),
              hangup_cause     = COALESCE($6, hangup_cause),
              recording_sid    = COALESCE($7, recording_sid),
              recording_url    = COALESCE($8, recording_url),
              recording_status = CASE WHEN $7 IS NOT NULL THEN 'PENDING' ELSE recording_status END,
              updated_at       = now()
        WHERE call_sid = $1
        RETURNING id, call_sid, status, duration_sec`,
      callSid, newStatus, extra.answeredAt ?? null, extra.endedAt ?? null,
      extra.durationSec ?? null, extra.hangupCause ?? null,
      extra.recordingSid ?? null, extra.recordingUrl ?? null,
    );
    return row;
  }

  async updateRecordingStatus(callSid: string, status: string, url?: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_sessions
          SET recording_status = $2,
              recording_url    = COALESCE($3, recording_url),
              updated_at       = now()
        WHERE call_sid = $1`,
      callSid, status, url ?? null,
    );
  }

  async updateTranscriptionStatus(callSid: string, status: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_sessions SET transcription_status = $2, updated_at = now()
        WHERE call_sid = $1`, callSid, status,
    );
  }

  // ── Call legs ─────────────────────────────────────────────────────────────

  async addLeg(sessionId: string, input: {
    legSid: string; legType?: string; participant: string;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO voice_call_legs (session_id, leg_sid, leg_type, participant)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      sessionId, input.legSid, input.legType ?? 'PARTICIPANT', input.participant,
    );
    return row;
  }

  async endLeg(legSid: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE voice_call_legs
          SET left_at = now(),
              duration_sec = EXTRACT(EPOCH FROM now() - joined_at)::int
        WHERE leg_sid = $1 AND left_at IS NULL`,
      legSid,
    );
  }

  async listLegs(sessionId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM voice_call_legs WHERE session_id = $1 ORDER BY joined_at`,
      sessionId,
    );
  }

  // ── DTMF ─────────────────────────────────────────────────────────────────

  async recordDtmf(sessionId: string, flowNode: string, digits: string) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO voice_dtmf_inputs (session_id, flow_node, digits)
       VALUES ($1,$2,$3)`, sessionId, flowNode, digits,
    );
  }

  // ── IVR trace ─────────────────────────────────────────────────────────────

  async appendTrace(sessionId: string, input: {
    nodeId: string; nodeType: string;
    inputData?: Record<string, any>; outputData?: Record<string, any>;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO voice_ivr_trace (session_id, node_id, node_type, input, output)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb) RETURNING id, entered_at`,
      sessionId, input.nodeId, input.nodeType,
      JSON.stringify(input.inputData ?? {}),
      JSON.stringify(input.outputData ?? {}),
    );
    return row;
  }

  async getTrace(sessionId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM voice_ivr_trace WHERE session_id = $1 ORDER BY entered_at`,
      sessionId,
    );
  }

  // ── Quality metrics ───────────────────────────────────────────────────────

  async recordQuality(sessionId: string, input: {
    mosScore?: number; jitterMs?: number; packetLossPct?: number;
    rttMs?: number; codec?: string;
  }) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO voice_quality_metrics
         (session_id, mos_score, jitter_ms, packet_loss_pct, rtt_ms, codec)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (session_id) DO UPDATE
         SET mos_score       = EXCLUDED.mos_score,
             jitter_ms       = EXCLUDED.jitter_ms,
             packet_loss_pct = EXCLUDED.packet_loss_pct,
             rtt_ms          = EXCLUDED.rtt_ms,
             codec           = EXCLUDED.codec,
             reported_at     = now()`,
      sessionId, input.mosScore ?? null, input.jitterMs ?? null,
      input.packetLossPct ?? null, input.rttMs ?? null, input.codec ?? null,
    );
  }

  // ── Analytics ─────────────────────────────────────────────────────────────

  async callStats(projectId: string, from: Date, to: Date) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT
         COUNT(*)                                          AS total,
         COUNT(*) FILTER (WHERE status = 'COMPLETED')     AS completed,
         COUNT(*) FILTER (WHERE status = 'FAILED')        AS failed,
         COUNT(*) FILTER (WHERE status = 'NO_ANSWER')     AS no_answer,
         COUNT(*) FILTER (WHERE direction = 'INBOUND')    AS inbound,
         COUNT(*) FILTER (WHERE direction = 'OUTBOUND')   AS outbound,
         AVG(duration_sec) FILTER (WHERE status = 'COMPLETED') AS avg_duration_sec,
         AVG(q.mos_score)                                 AS avg_mos
         FROM voice_sessions s
    LEFT JOIN voice_quality_metrics q ON q.session_id = s.id
        WHERE s.project_id = $1 AND s.created_at BETWEEN $2 AND $3`,
      projectId, from, to,
    );
    return row;
  }
}
