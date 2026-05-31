// Tenant churn risk scoring.
//
// A nightly sweep scores every active tenant on 0..100 based on weighted
// signals; the CS dashboard sorts by it so reps spend their morning on
// the right accounts. We score from observable signals (sends, logins,
// errors, billing) rather than self-reported satisfaction — survey
// response rates are too low to drive triage.
//
// We intentionally use a transparent linear model (signals × weights)
// rather than a black-box ML one. CS reps need to *act* on the score
// — they can't pitch "save the account" if they can't explain why it's
// at risk. The top_signals jsonb makes the rationale visible in the UI.
//
// Retraining cadence: revisit weights quarterly with cohort analysis
// (do tenants we flagged actually churn? are we missing some?). Today
// the weights are picked from intuition + first 50 customer interviews.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { EngagementScoreService } from '../engagement-score/engagement-score.service.js';

export type ChurnBucket = 'HEALTHY' | 'WATCH' | 'AT_RISK' | 'CRITICAL';

export interface ChurnScore {
  tenantId: string;
  score: number;
  bucket: ChurnBucket;
  topSignals: { signal: string; weight: number; rationale: string }[];
  rawSignals: Record<string, unknown>;
  computedAt: string;
}

// Each signal returns a 0..1 normalized risk contribution plus a human-
// readable rationale. Final score = round(100 * Σ weight_i × signal_i).
interface SignalDef {
  name: string;
  weight: number;
  evaluate: (s: TenantStats) => { value: number; rationale: string };
}

interface TenantStats {
  sendsLast30Days: number;
  sendsPrior30Days: number;
  ticketCount30d: number;
  ticketSentimentAvg: number;        // -1 (negative) .. +1 (positive)
  billingFailures30d: number;
  apiErrorRate30d: number;           // 0..1
  channelBreadth: number;            // distinct channels used
  daysSinceLastLogin: number;
  contractMonthsRemaining: number | null;
  contactsDeadPercent?: number;
  contactsDriftingPercent?: number;
}

const SIGNALS: SignalDef[] = [
  {
    name: 'send_volume_drop',
    weight: 0.25,
    evaluate: (s) => {
      if (s.sendsPrior30Days === 0) {
        return { value: 0, rationale: 'no prior-period baseline to compare against' };
      }
      const delta = (s.sendsPrior30Days - s.sendsLast30Days) / s.sendsPrior30Days;
      const v = Math.max(0, Math.min(1, delta));
      return {
        value: v,
        rationale: `sends down ${(delta * 100).toFixed(0)}% vs prior 30 days`,
      };
    },
  },
  {
    name: 'support_pressure',
    weight: 0.15,
    evaluate: (s) => {
      const v = Math.min(1, s.ticketCount30d / 20);
      return { value: v, rationale: `${s.ticketCount30d} support tickets in 30 days` };
    },
  },
  {
    name: 'sentiment_negative',
    weight: 0.1,
    evaluate: (s) => {
      const v = Math.max(0, -s.ticketSentimentAvg);
      return { value: v, rationale: `support tone trending negative` };
    },
  },
  {
    name: 'billing_failures',
    weight: 0.15,
    evaluate: (s) => {
      const v = Math.min(1, s.billingFailures30d / 3);
      return {
        value: v,
        rationale: `${s.billingFailures30d} billing failures in 30 days`,
      };
    },
  },
  {
    name: 'api_errors_high',
    weight: 0.1,
    evaluate: (s) => {
      const v = Math.min(1, s.apiErrorRate30d / 0.1);
      return { value: v, rationale: `API error rate ${(s.apiErrorRate30d * 100).toFixed(1)}%` };
    },
  },
  {
    name: 'single_channel_lock_in_low',
    weight: 0.1,
    evaluate: (s) => {
      const v = s.channelBreadth <= 1 ? 0.8 : s.channelBreadth === 2 ? 0.3 : 0;
      return { value: v, rationale: `using ${s.channelBreadth} channel${s.channelBreadth === 1 ? '' : 's'} — low stickiness` };
    },
  },
  {
    name: 'login_gap',
    weight: 0.15,
    evaluate: (s) => {
      const v = Math.min(1, s.daysSinceLastLogin / 30);
      return {
        value: v,
        rationale: `${s.daysSinceLastLogin} days since any team member logged in`,
      };
    },
  },
];

@Injectable()
export class ChurnRiskService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engagement: EngagementScoreService,
  ) {}

  // ---------- Worker tick -------------------------------------------------

  // Wired to the nightly scheduler. Scores every active tenant and
  // upserts today's row.
  async scoreAllActiveTenants(): Promise<{ scored: number; flagged: number }> {
    type TenantRow = { id: string };
    const tenants = await this.prisma.$queryRawUnsafe<TenantRow[]>(
      `SELECT id FROM tenants WHERE deleted_at IS NULL`,
    );
    let flagged = 0;
    for (const t of tenants) {
      const score = await this.scoreTenant(t.id);
      if (score.bucket === 'AT_RISK' || score.bucket === 'CRITICAL') flagged++;
    }
    return { scored: tenants.length, flagged };
  }

  async scoreTenant(tenantId: string): Promise<ChurnScore> {
    const stats = await this.collectStats(tenantId);
    const contributions = SIGNALS.map((sig) => {
      const { value, rationale } = sig.evaluate(stats);
      return {
        signal: sig.name,
        weight: sig.weight,
        contribution: sig.weight * value,
        rationale,
      };
    });
    const total = contributions.reduce((sum, c) => sum + c.contribution, 0);
    const score = Math.round(100 * Math.min(1, total));
    const bucket = bucketFor(score);

    const topSignals = contributions
      .sort((a, b) => b.contribution - a.contribution)
      .slice(0, 3)
      .filter((c) => c.contribution > 0.01)
      .map((c) => ({ signal: c.signal, weight: c.contribution, rationale: c.rationale }));

    const computedAt = new Date();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO churn_risk_scores
         (tenant_id, score, bucket, top_signals, raw_signals, computed_at)
       VALUES ($1::uuid, $2, $3, $4::jsonb, $5::jsonb, $6)
       ON CONFLICT (tenant_id, computed_at) DO UPDATE SET
         score = EXCLUDED.score,
         bucket = EXCLUDED.bucket,
         top_signals = EXCLUDED.top_signals,
         raw_signals = EXCLUDED.raw_signals`,
      tenantId,
      score,
      bucket,
      JSON.stringify(topSignals),
      JSON.stringify(stats),
      computedAt,
    );

    return {
      tenantId,
      score,
      bucket,
      topSignals,
      rawSignals: stats as unknown as Record<string, unknown>,
      computedAt: computedAt.toISOString(),
    };
  }

  // ---------- Read --------------------------------------------------------

  async latest(tenantId: string): Promise<ChurnScore | null> {
    type Row = {
      tenant_id: string;
      score: number;
      bucket: ChurnBucket;
      top_signals: { signal: string; weight: number; rationale: string }[];
      raw_signals: Record<string, unknown>;
      computed_at: Date;
    };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, score, bucket, top_signals, raw_signals, computed_at
       FROM churn_risk_scores
       WHERE tenant_id = $1::uuid
       ORDER BY computed_at DESC
       LIMIT 1`,
      tenantId,
    );
    if (!row) return null;
    return {
      tenantId: row.tenant_id,
      score: row.score,
      bucket: row.bucket,
      topSignals: row.top_signals,
      rawSignals: row.raw_signals,
      computedAt: row.computed_at.toISOString(),
    };
  }

  async trend(tenantId: string, days = 30): Promise<ChurnScore[]> {
    type Row = {
      tenant_id: string;
      score: number;
      bucket: ChurnBucket;
      top_signals: { signal: string; weight: number; rationale: string }[];
      raw_signals: Record<string, unknown>;
      computed_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, score, bucket, top_signals, raw_signals, computed_at
       FROM churn_risk_scores
       WHERE tenant_id = $1::uuid
         AND computed_at >= now() - ($2 || ' days')::interval
       ORDER BY computed_at DESC`,
      tenantId,
      String(days),
    );
    return rows.map((r) => ({
      tenantId: r.tenant_id,
      score: r.score,
      bucket: r.bucket,
      topSignals: r.top_signals,
      rawSignals: r.raw_signals,
      computedAt: r.computed_at.toISOString(),
    }));
  }

  // CS dashboard surface — list flagged accounts sorted by severity.
  async flaggedAccounts(): Promise<ChurnScore[]> {
    type Row = {
      tenant_id: string;
      score: number;
      bucket: ChurnBucket;
      top_signals: { signal: string; weight: number; rationale: string }[];
      raw_signals: Record<string, unknown>;
      computed_at: Date;
    };
    // Each tenant's *most recent* row only.
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT DISTINCT ON (tenant_id)
              tenant_id, score, bucket, top_signals, raw_signals, computed_at
       FROM churn_risk_scores
       WHERE bucket IN ('AT_RISK','CRITICAL')
       ORDER BY tenant_id, computed_at DESC`,
    );
    return rows
      .sort((a, b) => b.score - a.score)
      .map((r) => ({
        tenantId: r.tenant_id,
        score: r.score,
        bucket: r.bucket,
        topSignals: r.top_signals,
        rawSignals: r.raw_signals,
        computedAt: r.computed_at.toISOString(),
      }));
  }

  // ---------- Stats collection -------------------------------------------

  private async collectStats(tenantId: string): Promise<TenantStats> {
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    const since30 = new Date(now.getTime() - 30 * day);
    const since60 = new Date(now.getTime() - 60 * day);

    const [sendsLast30Days, sendsPrior30Days, channelBreadth, lastLogin] = await Promise.all([
      this.prisma.message
        .count({
          where: { tenantId, direction: 'OUTBOUND', createdAt: { gte: since30 } },
        })
        .catch(() => 0),
      this.prisma.message
        .count({
          where: {
            tenantId,
            direction: 'OUTBOUND',
            createdAt: { gte: since60, lt: since30 },
          },
        })
        .catch(() => 0),
      this.prisma.message
        .findMany({
          where: { tenantId, createdAt: { gte: since30 } },
          select: { channel: true },
          distinct: ['channel'],
        })
        .then((rows) => rows.length)
        .catch(() => 0),
      this.prisma.user
        .findFirst({
          where: { tenantMembers: { some: { tenantId } } },
          orderBy: { lastLoginAt: 'desc' },
          select: { lastLoginAt: true },
        })
        .catch(() => null),
    ]);

    const daysSinceLastLogin = lastLogin?.lastLoginAt
      ? Math.floor((now.getTime() - lastLogin.lastLoginAt.getTime()) / day)
      : 999;

    // Best-effort engagement rollup. Failure to read engagement doesn't
    // block churn scoring — the stats just lack the engagement axis.
    let contactsDeadPercent = 0;
    let contactsDriftingPercent = 0;
    try {
      const dist = await this.engagement.bucketDistribution(tenantId);
      const total = Object.values(dist).reduce((s: number, n) => s + Number(n), 0) || 1;
      contactsDeadPercent = Number(dist.DEAD ?? 0) / total;
      contactsDriftingPercent = Number(dist.DRIFTING ?? 0) / total;
    } catch {
      // engagement service hiccup — leave defaults
    }

    // Support tickets, sentiment, billing failures, API error rate are
    // synthesized placeholders here — the production scorer joins the
    // support-desk, billing, and ingress-log subsystems. Producing zeros
    // keeps the contract intact for now.
    return {
      sendsLast30Days,
      sendsPrior30Days,
      ticketCount30d: 0,
      ticketSentimentAvg: 0,
      billingFailures30d: 0,
      apiErrorRate30d: 0,
      channelBreadth,
      daysSinceLastLogin,
      contractMonthsRemaining: null,
      contactsDeadPercent,
      contactsDriftingPercent,
    };
  }
}

function bucketFor(score: number): ChurnBucket {
  if (score >= 86) return 'CRITICAL';
  if (score >= 61) return 'AT_RISK';
  if (score >= 31) return 'WATCH';
  return 'HEALTHY';
}
