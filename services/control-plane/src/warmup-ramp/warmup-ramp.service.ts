// Sender warmup ramp scheduler.
//
// `warmup` tracks reputation state; this module owns the day-by-day
// volume curve. The send pipeline asks `quotaForToday(senderId)` before
// each dispatch — if today's budget is exhausted, the message either
// gets delayed to tomorrow's window or routed via a fully-warmed peer
// sender.
//
// Default curves (overridable per ramp):
//   EMAIL_IP — Mailgun-style: 50 / 100 / 500 / 1k / 5k / 10k / 20k / 40k
//   SMS_SHORTCODE — carrier-imposed steps: 50 / 200 / 800 / 1500 / 3k
//   WHATSAPP_TIER — Meta tiers: 1000 / 10k / 100k unique recipients
//
// Auto-pause on reputation crater: when daily bounces exceed 4% or
// spam reports exceed 0.3% of attempted, the ramp flips to PAUSED with
// a `pause_reason`. Manually resume after the issue is resolved.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { EmailReputationService } from '../email-reputation/email-reputation.service.js';

export type RampKind = 'EMAIL_IP' | 'EMAIL_DOMAIN' | 'SMS_SHORTCODE' | 'WHATSAPP_TIER';
export type RampState = 'SCHEDULED' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'FAILED';

export interface ScheduleStep {
  day: number;
  sendBudget: number;
}

export interface Ramp {
  id: string;
  tenantId: string;
  projectId: string;
  senderId: string;
  kind: RampKind;
  state: RampState;
  schedule: ScheduleStep[];
  currentDay: number;
  sentToday: number;
  pauseReason: string | null;
  stableDaysRequired: number;
  stableDaysSoFar: number;
  lastAdvancedOn: string | null;
  createdAt: string;
  updatedAt: string;
}

const DEFAULT_CURVES: Record<RampKind, number[]> = {
  EMAIL_IP: [50, 100, 500, 1000, 5000, 10000, 20000, 40000, 80000, 150000],
  EMAIL_DOMAIN: [200, 500, 1500, 5000, 15000, 40000, 100000],
  SMS_SHORTCODE: [50, 200, 800, 1500, 3000, 6000, 10000],
  WHATSAPP_TIER: [1000, 10000, 100000, 1_000_000],
};

const BOUNCE_PCT_PAUSE = 0.04;        // 4%
const SPAM_PCT_PAUSE = 0.003;         // 0.3%

@Injectable()
export class WarmupRampService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reputation: EmailReputationService,
  ) {}

  // ---------- Create ------------------------------------------------------

  async create(input: {
    tenantId: string;
    projectId: string;
    senderId: string;
    kind: RampKind;
    schedule?: ScheduleStep[];
    stableDaysRequired?: number;
    createdBy: string;
  }): Promise<Ramp> {
    const schedule = input.schedule ?? defaultCurve(input.kind);
    if (schedule.length === 0) throw new BadRequestException('schedule must not be empty');
    for (const step of schedule) {
      if (step.day < 1 || step.sendBudget < 0) {
        throw new BadRequestException(`invalid schedule step ${JSON.stringify(step)}`);
      }
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO warmup_ramps
         (id, tenant_id, project_id, sender_id, kind, schedule, stable_days_required, created_by)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::jsonb, COALESCE($7, 7), $8::uuid)`,
      id,
      input.tenantId,
      input.projectId,
      input.senderId,
      input.kind,
      JSON.stringify(schedule),
      input.stableDaysRequired,
      input.createdBy,
    );
    return (await this.get({ tenantId: input.tenantId, id }))!;
  }

  // ---------- Lifecycle ---------------------------------------------------

  async setState(input: {
    tenantId: string;
    id: string;
    state: RampState;
    reason?: string;
  }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE warmup_ramps
       SET state = $3,
           pause_reason = CASE WHEN $3 = 'PAUSED' THEN $4 ELSE NULL END,
           updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
      input.state,
      input.reason ?? null,
    );
    if (result === 0) throw new NotFoundException('ramp not found');
  }

  // Hot path: dispatcher calls this before every send to know whether
  // there's budget left today.
  async quotaForToday(senderId: string): Promise<{
    rampId: string | null;
    sendBudget: number;
    sentToday: number;
    remaining: number;
    state: RampState | null;
  }> {
    type Row = {
      id: string;
      state: RampState;
      current_day: number;
      sent_today: number;
      schedule: ScheduleStep[];
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, state, current_day, sent_today, schedule
       FROM warmup_ramps WHERE sender_id = $1::uuid`,
      senderId,
    );
    if (!row) {
      // No ramp = no constraint.
      return { rampId: null, sendBudget: Number.MAX_SAFE_INTEGER, sentToday: 0, remaining: Number.MAX_SAFE_INTEGER, state: null };
    }
    if (row.state === 'COMPLETED') {
      return { rampId: row.id, sendBudget: Number.MAX_SAFE_INTEGER, sentToday: row.sent_today, remaining: Number.MAX_SAFE_INTEGER, state: row.state };
    }
    if (row.state !== 'ACTIVE') {
      return { rampId: row.id, sendBudget: 0, sentToday: row.sent_today, remaining: 0, state: row.state };
    }
    const step = row.schedule.find((s) => s.day === row.current_day) ?? row.schedule[row.schedule.length - 1];
    return {
      rampId: row.id,
      sendBudget: step.sendBudget,
      sentToday: row.sent_today,
      remaining: Math.max(0, step.sendBudget - row.sent_today),
      state: row.state,
    };
  }

  // Send pipeline reports each attempted send so the ramp keeps its
  // running totals + the daily counter table is correct.
  async recordAttempt(input: {
    rampId: string;
    delivered: boolean;
    bounced?: boolean;
    spamReport?: boolean;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE warmup_ramps
       SET sent_today = sent_today + 1,
           updated_at = now()
       WHERE id = $1::uuid`,
      input.rampId,
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO warmup_ramp_daily
         (ramp_id, day, send_budget, sends_attempted, sends_delivered, bounces, spam_reports)
       VALUES ($1::uuid, CURRENT_DATE,
               COALESCE((SELECT (s->>'sendBudget')::int
                         FROM warmup_ramps r,
                              jsonb_array_elements(r.schedule) s
                         WHERE r.id = $1::uuid AND (s->>'day')::int = r.current_day
                         LIMIT 1), 0),
               1, $2::int, $3::int, $4::int)
       ON CONFLICT (ramp_id, day) DO UPDATE SET
         sends_attempted = warmup_ramp_daily.sends_attempted + 1,
         sends_delivered = warmup_ramp_daily.sends_delivered + EXCLUDED.sends_delivered,
         bounces = warmup_ramp_daily.bounces + EXCLUDED.bounces,
         spam_reports = warmup_ramp_daily.spam_reports + EXCLUDED.spam_reports`,
      input.rampId,
      input.delivered ? 1 : 0,
      input.bounced ? 1 : 0,
      input.spamReport ? 1 : 0,
    );
  }

  // ---------- Daily worker tick ------------------------------------------

  // Run at the start of each tenant-local day. Advances the schedule
  // pointer, auto-pauses on reputation crater, advances stable-days
  // counter once the curve plateaus.
  async advance(input: { rampId: string }): Promise<{ newState: RampState; newDay: number }> {
    type Row = {
      id: string;
      tenant_id: string;
      kind: RampKind;
      state: RampState;
      current_day: number;
      schedule: ScheduleStep[];
      stable_days_required: number;
      stable_days_so_far: number;
      last_advanced_on: Date | null;
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, tenant_id, kind, state, current_day, schedule, stable_days_required,
              stable_days_so_far, last_advanced_on
       FROM warmup_ramps WHERE id = $1::uuid FOR UPDATE`,
      input.rampId,
    );
    if (!row) throw new NotFoundException('ramp not found');
    if (row.state === 'COMPLETED' || row.state === 'FAILED') {
      return { newState: row.state, newDay: row.current_day };
    }
    // Reputation precondition (email ramps only). If the tenant's IP pool
    // has any BLACKLISTED or SUSPENDED address, freezing the ramp is more
    // useful than continuing to climb the curve — the next-tier volume
    // would only deepen the reputation hole. Best-effort: a reputation
    // service hiccup must not block the daily advance.
    if (row.kind === 'EMAIL_IP' || row.kind === 'EMAIL_DOMAIN') {
      const worst = await this.reputation
        .tenantWorstStatus(row.tenant_id)
        .catch(() => null);
      if (worst === 'BLACKLISTED' || worst === 'SUSPENDED') {
        await this.prisma.$executeRawUnsafe(
          `UPDATE warmup_ramps
           SET state = 'PAUSED',
               pause_reason = $2,
               updated_at = now()
           WHERE id = $1::uuid`,
          input.rampId,
          `email reputation ${worst.toLowerCase()} — ramp frozen until pool recovers`,
        );
        return { newState: 'PAUSED', newDay: row.current_day };
      }
    }
    // Check yesterday's quality for auto-pause.
    type YesterdayRow = { sends_attempted: number; bounces: number; spam_reports: number };
    const [yest] = await this.prisma.$queryRawUnsafe<YesterdayRow[]>(
      `SELECT sends_attempted, bounces, spam_reports
       FROM warmup_ramp_daily
       WHERE ramp_id = $1::uuid AND day = (CURRENT_DATE - INTERVAL '1 day')`,
      input.rampId,
    );
    if (yest && yest.sends_attempted >= 100) {
      const bouncePct = yest.bounces / yest.sends_attempted;
      const spamPct = yest.spam_reports / yest.sends_attempted;
      if (bouncePct > BOUNCE_PCT_PAUSE || spamPct > SPAM_PCT_PAUSE) {
        await this.prisma.$executeRawUnsafe(
          `UPDATE warmup_ramps
           SET state = 'PAUSED',
               pause_reason = $2,
               updated_at = now()
           WHERE id = $1::uuid`,
          input.rampId,
          `bounce ${(bouncePct * 100).toFixed(2)}% spam ${(spamPct * 100).toFixed(3)}%`,
        );
        return { newState: 'PAUSED', newDay: row.current_day };
      }
    }
    // Advance day pointer. Reset sent_today.
    const maxDay = row.schedule[row.schedule.length - 1].day;
    const nextDay = Math.min(row.current_day + 1, maxDay);
    let stableDaysSoFar = row.stable_days_so_far;
    let newState: RampState = row.state === 'SCHEDULED' ? 'ACTIVE' : row.state;
    if (nextDay === maxDay) stableDaysSoFar++;
    if (stableDaysSoFar >= row.stable_days_required) newState = 'COMPLETED';

    await this.prisma.$executeRawUnsafe(
      `UPDATE warmup_ramps
       SET current_day = $2,
           sent_today = 0,
           state = $3,
           stable_days_so_far = $4,
           last_advanced_on = CURRENT_DATE,
           updated_at = now()
       WHERE id = $1::uuid`,
      input.rampId,
      nextDay,
      newState,
      stableDaysSoFar,
    );
    return { newState, newDay: nextDay };
  }

  // Sweep entry — called daily; advances every ACTIVE ramp.
  async advanceAll(): Promise<{ advanced: number }> {
    type Row = { id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id FROM warmup_ramps
       WHERE state IN ('SCHEDULED','ACTIVE')
         AND (last_advanced_on IS NULL OR last_advanced_on < CURRENT_DATE)`,
    );
    let advanced = 0;
    for (const r of rows) {
      await this.advance({ rampId: r.id }).catch(() => undefined);
      advanced++;
    }
    return { advanced };
  }

  // ---------- Read --------------------------------------------------------

  async list(tenantId: string): Promise<Ramp[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRamp[]>(
      `SELECT * FROM warmup_ramps WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toRamp);
  }

  async get(input: { tenantId: string; id: string }): Promise<Ramp | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRamp[]>(
      `SELECT * FROM warmup_ramps WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toRamp(row) : null;
  }

  async dailyHistory(rampId: string): Promise<{
    day: string;
    sendBudget: number;
    sendsAttempted: number;
    sendsDelivered: number;
    bounces: number;
    spamReports: number;
  }[]> {
    type Row = {
      day: Date;
      send_budget: number;
      sends_attempted: number;
      sends_delivered: number;
      bounces: number;
      spam_reports: number;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT day, send_budget, sends_attempted, sends_delivered, bounces, spam_reports
       FROM warmup_ramp_daily
       WHERE ramp_id = $1::uuid
       ORDER BY day ASC`,
      rampId,
    );
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      sendBudget: r.send_budget,
      sendsAttempted: r.sends_attempted,
      sendsDelivered: r.sends_delivered,
      bounces: r.bounces,
      spamReports: r.spam_reports,
    }));
  }
}

function defaultCurve(kind: RampKind): ScheduleStep[] {
  return DEFAULT_CURVES[kind].map((sendBudget, i) => ({ day: i + 1, sendBudget }));
}

interface RawRamp {
  id: string;
  tenant_id: string;
  project_id: string;
  sender_id: string;
  kind: RampKind;
  state: RampState;
  schedule: ScheduleStep[];
  current_day: number;
  sent_today: number;
  pause_reason: string | null;
  stable_days_required: number;
  stable_days_so_far: number;
  last_advanced_on: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toRamp(r: RawRamp): Ramp {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    senderId: r.sender_id,
    kind: r.kind,
    state: r.state,
    schedule: r.schedule,
    currentDay: r.current_day,
    sentToday: r.sent_today,
    pauseReason: r.pause_reason,
    stableDaysRequired: r.stable_days_required,
    stableDaysSoFar: r.stable_days_so_far,
    lastAdvancedOn: r.last_advanced_on?.toISOString().slice(0, 10) ?? null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
