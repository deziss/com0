// Trial-to-paid conversion tracking.
//
// Sales team's daily question: "of the 47 trials active right now, which
// 5 are most likely to convert this week?". We model the funnel:
// signup → trial started → trial activity (counted) → upgrade or expire.
//
// Trial-health score (0..100) is a transparent linear weighting of the
// activity counters — the dashboard explains "this trial is at 73 because
// they've sent 1,200 messages, configured 2 agents, and wired a webhook"
// rather than hiding behind a black-box ML model.
//
// On upgrade, the billing module calls `convert()` which closes the
// trial_episode and stamps the conversion revenue. On expiry, the
// scheduler flips ACTIVE → EXPIRED.

import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type TrialState = 'ACTIVE' | 'CONVERTED' | 'EXPIRED' | 'CANCELLED';
export type OfferKind = 'EXTEND' | 'DISCOUNT' | 'CREDIT' | 'WAIVE_FEE';
export type OfferState = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED';

export interface TrialEpisode {
  id: string;
  tenantId: string;
  planTier: string;
  startedAt: string;
  expiresAt: string;
  state: TrialState;
  startedBy: string | null;
  conversionSubscriptionId: string | null;
  conversionRevenueCents: number | null;
  convertedAt: string | null;
  endedAt: string | null;
}

export interface TrialActivities {
  episodeId: string;
  messagesSent: number;
  apiCalls: number;
  agentsConfigured: number;
  webhooksWired: number;
  teamInvited: boolean;
  paymentMethodAdded: boolean;
  healthScore: number;
  lastActivityAt: string | null;
  updatedAt: string;
}

export interface TrialOffer {
  id: string;
  episodeId: string;
  kind: OfferKind;
  value: number;
  reason: string | null;
  state: OfferState;
  expiresAt: string | null;
  offeredAt: string;
  decidedAt: string | null;
  offeredBy: string | null;
}

const HEALTH_WEIGHTS = {
  messagesSent: 0.5,            // per message, capped at 30
  apiCalls: 0.2,                // per call, capped at 10
  agentsConfigured: 5,
  webhooksWired: 5,
  teamInvited: 10,
  paymentMethodAdded: 20,
};

@Injectable()
export class TrialConversionService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle ---------------------------------------------------

  async startTrial(input: {
    tenantId: string;
    planTier: string;
    durationDays: number;
    startedBy: string;
  }): Promise<TrialEpisode> {
    if (input.durationDays < 1 || input.durationDays > 90) {
      throw new BadRequestException('durationDays must be 1..90');
    }
    const [active] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM trial_episodes
       WHERE tenant_id = $1::uuid AND state = 'ACTIVE'
       LIMIT 1`,
      input.tenantId,
    );
    if (active) throw new ConflictException('tenant already has an active trial');

    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + input.durationDays * 24 * 60 * 60 * 1000);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO trial_episodes
         (id, tenant_id, plan_tier, expires_at, started_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid)`,
      id,
      input.tenantId,
      input.planTier,
      expiresAt,
      input.startedBy,
    );
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO trial_activities (episode_id) VALUES ($1::uuid)`,
      id,
    );
    return (await this.getEpisode(id))!;
  }

  async convert(input: {
    episodeId: string;
    subscriptionId: string;
    revenueCents: number;
  }): Promise<TrialEpisode> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE trial_episodes
       SET state = 'CONVERTED',
           conversion_subscription_id = $2::uuid,
           conversion_revenue_cents = $3,
           converted_at = now(),
           ended_at = now()
       WHERE id = $1::uuid AND state = 'ACTIVE'`,
      input.episodeId,
      input.subscriptionId,
      input.revenueCents,
    );
    if (result === 0) throw new ConflictException('episode not active');
    return (await this.getEpisode(input.episodeId))!;
  }

  async cancel(input: { episodeId: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE trial_episodes
       SET state = 'CANCELLED', ended_at = now()
       WHERE id = $1::uuid AND state = 'ACTIVE'`,
      input.episodeId,
    );
  }

  // Sweep: ACTIVE trials past expiry flip to EXPIRED. Wired hourly.
  async sweepExpired(): Promise<{ expired: number }> {
    const expired = await this.prisma.$executeRawUnsafe(
      `UPDATE trial_episodes
       SET state = 'EXPIRED', ended_at = now()
       WHERE state = 'ACTIVE' AND expires_at <= now()`,
    );
    return { expired };
  }

  // ---------- Activity counters -------------------------------------------

  async recordActivity(input: {
    tenantId: string;
    activity:
      | { kind: 'MESSAGE_SENT'; delta?: number }
      | { kind: 'API_CALL'; delta?: number }
      | { kind: 'AGENT_CONFIGURED' }
      | { kind: 'WEBHOOK_WIRED' }
      | { kind: 'TEAM_INVITED' }
      | { kind: 'PAYMENT_METHOD_ADDED' };
  }): Promise<TrialActivities | null> {
    const episode = await this.activeEpisodeFor(input.tenantId);
    if (!episode) return null;
    const delta = (input.activity as { delta?: number }).delta ?? 1;
    let updateSql = '';
    switch (input.activity.kind) {
      case 'MESSAGE_SENT':
        updateSql = `messages_sent = messages_sent + ${Number(delta)}`;
        break;
      case 'API_CALL':
        updateSql = `api_calls = api_calls + ${Number(delta)}`;
        break;
      case 'AGENT_CONFIGURED':
        updateSql = `agents_configured = agents_configured + 1`;
        break;
      case 'WEBHOOK_WIRED':
        updateSql = `webhooks_wired = webhooks_wired + 1`;
        break;
      case 'TEAM_INVITED':
        updateSql = `team_invited = TRUE`;
        break;
      case 'PAYMENT_METHOD_ADDED':
        updateSql = `payment_method_added = TRUE`;
        break;
    }
    await this.prisma.$executeRawUnsafe(
      `UPDATE trial_activities
       SET last_activity_at = now(),
           updated_at = now()
           ${updateSql ? `, ` + updateSql : ''}
       WHERE episode_id = $1::uuid`,
      episode.id,
    );
    await this.refreshHealthScore(episode.id);
    return this.activitiesFor(episode.id);
  }

  // ---------- Read --------------------------------------------------------

  async getEpisode(id: string): Promise<TrialEpisode | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawEpisode[]>(
      `SELECT * FROM trial_episodes WHERE id = $1::uuid`,
      id,
    );
    return row ? toEpisode(row) : null;
  }

  async listForTenant(tenantId: string): Promise<TrialEpisode[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawEpisode[]>(
      `SELECT * FROM trial_episodes
       WHERE tenant_id = $1::uuid
       ORDER BY started_at DESC`,
      tenantId,
    );
    return rows.map(toEpisode);
  }

  async activitiesFor(episodeId: string): Promise<TrialActivities | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawActivities[]>(
      `SELECT * FROM trial_activities WHERE episode_id = $1::uuid`,
      episodeId,
    );
    return row ? toActivities(row) : null;
  }

  // The "trial conversion likelihood" leaderboard.
  async leaderboard(limit = 25): Promise<{
    episode: TrialEpisode;
    activities: TrialActivities;
  }[]> {
    const lim = Math.min(limit, 200);
    type Row = RawEpisode & RawActivities & { activity_episode_id: string };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT e.*, a.episode_id AS activity_episode_id,
              a.messages_sent, a.api_calls, a.agents_configured, a.webhooks_wired,
              a.team_invited, a.payment_method_added, a.health_score,
              a.last_activity_at, a.updated_at AS activities_updated_at
       FROM trial_episodes e
       JOIN trial_activities a ON a.episode_id = e.id
       WHERE e.state = 'ACTIVE'
       ORDER BY a.health_score DESC
       LIMIT $1`,
      lim,
    );
    return rows.map((r) => ({
      episode: toEpisode(r),
      activities: toActivities({
        episode_id: r.activity_episode_id,
        messages_sent: r.messages_sent,
        api_calls: r.api_calls,
        agents_configured: r.agents_configured,
        webhooks_wired: r.webhooks_wired,
        team_invited: r.team_invited,
        payment_method_added: r.payment_method_added,
        health_score: r.health_score,
        last_activity_at: r.last_activity_at,
        updated_at: r.updated_at,
      }),
    }));
  }

  // ---------- Offers ------------------------------------------------------

  async extendOffer(input: {
    episodeId: string;
    kind: OfferKind;
    value: number;
    reason?: string;
    expiresAt?: string;
    offeredBy: string;
  }): Promise<TrialOffer> {
    if (input.value <= 0) throw new BadRequestException('value must be positive');
    if (input.kind === 'DISCOUNT' && (input.value < 1 || input.value > 100)) {
      throw new BadRequestException('DISCOUNT value must be 1..100');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO trial_offers
         (id, episode_id, kind, value, reason, expires_at, offered_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid)`,
      id,
      input.episodeId,
      input.kind,
      input.value,
      input.reason ?? null,
      input.expiresAt ? new Date(input.expiresAt) : null,
      input.offeredBy,
    );
    return (await this.getOffer(id))!;
  }

  async respondToOffer(input: {
    offerId: string;
    accepted: boolean;
  }): Promise<TrialOffer> {
    const [row] = await this.prisma.$queryRawUnsafe<RawOffer[]>(
      `UPDATE trial_offers
       SET state = $2, decided_at = now()
       WHERE id = $1::uuid AND state = 'PENDING'
       RETURNING *`,
      input.offerId,
      input.accepted ? 'ACCEPTED' : 'DECLINED',
    );
    if (!row) throw new NotFoundException('offer not pending or not found');
    if (input.accepted && row.kind === 'EXTEND') {
      await this.prisma.$executeRawUnsafe(
        `UPDATE trial_episodes
         SET expires_at = expires_at + ($2 || ' days')::interval
         WHERE id = $1::uuid AND state = 'ACTIVE'`,
        row.episode_id,
        String(row.value),
      );
    }
    return toOffer(row);
  }

  async getOffer(id: string): Promise<TrialOffer | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawOffer[]>(
      `SELECT * FROM trial_offers WHERE id = $1::uuid`,
      id,
    );
    return row ? toOffer(row) : null;
  }

  async offersFor(episodeId: string): Promise<TrialOffer[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawOffer[]>(
      `SELECT * FROM trial_offers
       WHERE episode_id = $1::uuid
       ORDER BY offered_at DESC`,
      episodeId,
    );
    return rows.map(toOffer);
  }

  // ---------- Internals --------------------------------------------------

  private async activeEpisodeFor(tenantId: string): Promise<{ id: string } | null> {
    const [row] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM trial_episodes
       WHERE tenant_id = $1::uuid AND state = 'ACTIVE'
       LIMIT 1`,
      tenantId,
    );
    return row ?? null;
  }

  private async refreshHealthScore(episodeId: string): Promise<void> {
    const activities = await this.activitiesFor(episodeId);
    if (!activities) return;
    let score = 0;
    score += Math.min(activities.messagesSent, 60) * HEALTH_WEIGHTS.messagesSent;
    score += Math.min(activities.apiCalls, 50) * HEALTH_WEIGHTS.apiCalls;
    score += Math.min(activities.agentsConfigured, 4) * HEALTH_WEIGHTS.agentsConfigured;
    score += Math.min(activities.webhooksWired, 4) * HEALTH_WEIGHTS.webhooksWired;
    if (activities.teamInvited) score += HEALTH_WEIGHTS.teamInvited;
    if (activities.paymentMethodAdded) score += HEALTH_WEIGHTS.paymentMethodAdded;
    const clamped = Math.max(0, Math.min(100, Math.round(score)));
    await this.prisma.$executeRawUnsafe(
      `UPDATE trial_activities SET health_score = $2 WHERE episode_id = $1::uuid`,
      episodeId,
      clamped,
    );
  }
}

interface RawEpisode {
  id: string;
  tenant_id: string;
  plan_tier: string;
  started_at: Date;
  expires_at: Date;
  state: TrialState;
  started_by: string | null;
  conversion_subscription_id: string | null;
  conversion_revenue_cents: bigint | number | null;
  converted_at: Date | null;
  ended_at: Date | null;
}

interface RawActivities {
  episode_id: string;
  messages_sent: number;
  api_calls: number;
  agents_configured: number;
  webhooks_wired: number;
  team_invited: boolean;
  payment_method_added: boolean;
  health_score: number;
  last_activity_at: Date | null;
  updated_at: Date;
}

interface RawOffer {
  id: string;
  episode_id: string;
  kind: OfferKind;
  value: number;
  reason: string | null;
  state: OfferState;
  expires_at: Date | null;
  offered_at: Date;
  decided_at: Date | null;
  offered_by: string | null;
}

function toEpisode(r: RawEpisode): TrialEpisode {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    planTier: r.plan_tier,
    startedAt: r.started_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    state: r.state,
    startedBy: r.started_by,
    conversionSubscriptionId: r.conversion_subscription_id,
    conversionRevenueCents:
      r.conversion_revenue_cents === null ? null : Number(r.conversion_revenue_cents),
    convertedAt: r.converted_at?.toISOString() ?? null,
    endedAt: r.ended_at?.toISOString() ?? null,
  };
}

function toActivities(r: RawActivities): TrialActivities {
  return {
    episodeId: r.episode_id,
    messagesSent: r.messages_sent,
    apiCalls: r.api_calls,
    agentsConfigured: r.agents_configured,
    webhooksWired: r.webhooks_wired,
    teamInvited: r.team_invited,
    paymentMethodAdded: r.payment_method_added,
    healthScore: r.health_score,
    lastActivityAt: r.last_activity_at?.toISOString() ?? null,
    updatedAt: r.updated_at.toISOString(),
  };
}

function toOffer(r: RawOffer): TrialOffer {
  return {
    id: r.id,
    episodeId: r.episode_id,
    kind: r.kind,
    value: r.value,
    reason: r.reason,
    state: r.state,
    expiresAt: r.expires_at?.toISOString() ?? null,
    offeredAt: r.offered_at.toISOString(),
    decidedAt: r.decided_at?.toISOString() ?? null,
    offeredBy: r.offered_by,
  };
}
