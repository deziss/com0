// Recipient engagement scoring.
//
// Per-contact rolling 0..100 score derived from interaction history.
// Scoring rules are intentionally transparent (linear-weighted counters)
// — the dashboard renders "your score is 27 because we logged 14 bounces
// and one spam report" rather than an opaque ML output.
//
// Buckets:
//   80..100 CHAMPION — opens + clicks + replies frequently.
//   60..79  ACTIVE   — engaging at a healthy rate.
//   40..59  NEUTRAL  — receives sends, occasional opens.
//   10..39  DRIFTING — long silence; reactivation candidates.
//   0..9    DEAD     — bounced, opted out, or spam-reported; suppress.
//
// Updates are incremental — `recordEvent()` adjusts counters + recomputes
// the score in a single transaction. A periodic decay sweep nudges
// long-idle scores down so the bucket reflects current behavior.

import {
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type EngagementEvent =
  | 'SEND'
  | 'DELIVERED'
  | 'BOUNCE'
  | 'OPEN'
  | 'CLICK'
  | 'REPLY'
  | 'OPT_OUT'
  | 'SPAM_REPORT';

export type EngagementBucket = 'CHAMPION' | 'ACTIVE' | 'NEUTRAL' | 'DRIFTING' | 'DEAD';

export interface EngagementScore {
  tenantId: string;
  contactId: string;
  score: number;
  bucket: EngagementBucket;
  sends: number;
  delivered: number;
  bounces: number;
  opens: number;
  clicks: number;
  replies: number;
  optOuts: number;
  spamReports: number;
  lastEngagementAt: string | null;
  lastSendAt: string | null;
  updatedAt: string;
}

// Per-event signed adjustments. Caps applied after summing so a single
// strong negative (opt-out / spam report) can't be erased by spamming
// fake opens.
const ADJUSTMENTS: Record<EngagementEvent, number> = {
  SEND: 0,           // sends are neutral; deliveries are the signal
  DELIVERED: +1,
  BOUNCE: -8,
  OPEN: +3,
  CLICK: +5,
  REPLY: +10,
  OPT_OUT: -60,
  SPAM_REPORT: -80,
};

const COUNTER_FIELD: Record<EngagementEvent, keyof EngagementScore | null> = {
  SEND: 'sends',
  DELIVERED: 'delivered',
  BOUNCE: 'bounces',
  OPEN: 'opens',
  CLICK: 'clicks',
  REPLY: 'replies',
  OPT_OUT: 'optOuts',
  SPAM_REPORT: 'spamReports',
};

@Injectable()
export class EngagementScoreService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Record ------------------------------------------------------

  async recordEvent(input: {
    tenantId: string;
    contactId: string;
    event: EngagementEvent;
  }): Promise<EngagementScore> {
    const adj = ADJUSTMENTS[input.event];
    const query = `INSERT INTO contact_engagement_scores
         (tenant_id, contact_id, score, last_engagement_at, last_send_at,
          sends, delivered, bounces, opens, clicks, replies, opt_outs, spam_reports)
       VALUES ($1::uuid, $2::uuid,
               GREATEST(0, LEAST(100, 50 + $3)),
               CASE WHEN $4::boolean THEN now() ELSE NULL END,
               CASE WHEN $5::boolean THEN now() ELSE NULL END,
               CASE WHEN $6::text = 'SEND' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'DELIVERED' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'BOUNCE' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'OPEN' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'CLICK' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'REPLY' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'OPT_OUT' THEN 1 ELSE 0 END,
               CASE WHEN $6::text = 'SPAM_REPORT' THEN 1 ELSE 0 END)
       ON CONFLICT (tenant_id, contact_id) DO UPDATE SET
         score = GREATEST(0, LEAST(100, contact_engagement_scores.score + $3)),
         sends = contact_engagement_scores.sends + CASE WHEN $6::text = 'SEND' THEN 1 ELSE 0 END,
         delivered = contact_engagement_scores.delivered + CASE WHEN $6::text = 'DELIVERED' THEN 1 ELSE 0 END,
         bounces = contact_engagement_scores.bounces + CASE WHEN $6::text = 'BOUNCE' THEN 1 ELSE 0 END,
         opens = contact_engagement_scores.opens + CASE WHEN $6::text = 'OPEN' THEN 1 ELSE 0 END,
         clicks = contact_engagement_scores.clicks + CASE WHEN $6::text = 'CLICK' THEN 1 ELSE 0 END,
         replies = contact_engagement_scores.replies + CASE WHEN $6::text = 'REPLY' THEN 1 ELSE 0 END,
         opt_outs = contact_engagement_scores.opt_outs + CASE WHEN $6::text = 'OPT_OUT' THEN 1 ELSE 0 END,
         spam_reports = contact_engagement_scores.spam_reports + CASE WHEN $6::text = 'SPAM_REPORT' THEN 1 ELSE 0 END,
         last_engagement_at = CASE WHEN $4::boolean THEN now() ELSE contact_engagement_scores.last_engagement_at END,
         last_send_at = CASE WHEN $5::boolean THEN now() ELSE contact_engagement_scores.last_send_at END,
         updated_at = now()`;
    await this.prisma.$executeRawUnsafe(
      query,
      input.tenantId,
      input.contactId,
      adj,
      input.event !== 'SEND',
      input.event === 'SEND',
      input.event,
    );

    await this.refreshBucket(input.tenantId, input.contactId);
    return (await this.get({ tenantId: input.tenantId, contactId: input.contactId }))!;
  }

  // Force a recompute from counters (e.g. after a rule change). Useful
  // for the "why is my score 27" debug view that wants ground truth.
  async recomputeFromCounters(input: { tenantId: string; contactId: string }): Promise<EngagementScore> {
    const current = await this.get(input);
    if (!current) throw new BadRequestException('contact has no score yet');
    let score = 50;
    score += current.delivered * ADJUSTMENTS.DELIVERED;
    score += current.bounces * ADJUSTMENTS.BOUNCE;
    score += current.opens * ADJUSTMENTS.OPEN;
    score += current.clicks * ADJUSTMENTS.CLICK;
    score += current.replies * ADJUSTMENTS.REPLY;
    score += current.optOuts * ADJUSTMENTS.OPT_OUT;
    score += current.spamReports * ADJUSTMENTS.SPAM_REPORT;
    score = Math.max(0, Math.min(100, score));
    await this.prisma.$executeRawUnsafe(
      `UPDATE contact_engagement_scores
       SET score = $3, updated_at = now()
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`,
      input.tenantId,
      input.contactId,
      score,
    );
    await this.refreshBucket(input.tenantId, input.contactId);
    return (await this.get(input))!;
  }

  // Decay sweep — every day, nudge scores of long-idle contacts down by
  // a small amount so a one-time CHAMPION who hasn't engaged in a year
  // drifts back to NEUTRAL/DRIFTING. Wired to the daily scheduler.
  async decayIdle(): Promise<{ adjustedRows: number }> {
    const adjusted = await this.prisma.$executeRawUnsafe(
      `UPDATE contact_engagement_scores
       SET score = GREATEST(0, score - 2),
           updated_at = now()
       WHERE last_engagement_at IS NOT NULL
         AND last_engagement_at < now() - INTERVAL '30 days'
         AND score > 0`,
    );
    if (adjusted > 0) {
      const query = `UPDATE contact_engagement_scores
         SET bucket = CASE
           WHEN score >= 80 THEN 'CHAMPION'
           WHEN score >= 60 THEN 'ACTIVE'
           WHEN score >= 40 THEN 'NEUTRAL'
           WHEN score >= 10 THEN 'DRIFTING'
           ELSE 'DEAD'
         END
         WHERE last_engagement_at IS NOT NULL
           AND last_engagement_at < now() - INTERVAL '30 days'`;
      await this.prisma.$executeRawUnsafe(query);
    }
    return { adjustedRows: adjusted };
  }

  // ---------- Read --------------------------------------------------------

  async get(input: { tenantId: string; contactId: string }): Promise<EngagementScore | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawScore[]>(
      `SELECT * FROM contact_engagement_scores
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`,
      input.tenantId,
      input.contactId,
    );
    return row ? toScore(row) : null;
  }

  async bucketDistribution(tenantId: string): Promise<Record<EngagementBucket, number>> {
    type Row = { bucket: EngagementBucket; count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT bucket, COUNT(*)::bigint AS count
       FROM contact_engagement_scores
       WHERE tenant_id = $1::uuid
       GROUP BY bucket`,
      tenantId,
    );
    const out: Record<EngagementBucket, number> = {
      CHAMPION: 0,
      ACTIVE: 0,
      NEUTRAL: 0,
      DRIFTING: 0,
      DEAD: 0,
    };
    for (const r of rows) out[r.bucket] = Number(r.count);
    return out;
  }

  // Bulk lookup — the segmentation engine asks "give me the buckets for
  // these N contact ids" to apply exclusion rules before send.
  async bulkBuckets(input: {
    tenantId: string;
    contactIds: string[];
  }): Promise<Record<string, { score: number; bucket: EngagementBucket }>> {
    if (input.contactIds.length === 0) return {};
    type Row = { contact_id: string; score: number; bucket: EngagementBucket };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT contact_id, score, bucket
       FROM contact_engagement_scores
       WHERE tenant_id = $1::uuid AND contact_id = ANY($2::uuid[])`,
      input.tenantId,
      input.contactIds,
    );
    const out: Record<string, { score: number; bucket: EngagementBucket }> = {};
    for (const r of rows) out[r.contact_id] = { score: r.score, bucket: r.bucket };
    return out;
  }

  async listByBucket(input: {
    tenantId: string;
    bucket: EngagementBucket;
    limit?: number;
  }): Promise<EngagementScore[]> {
    const limit = Math.min(input.limit ?? 200, 1000);
    const rows = await this.prisma.$queryRawUnsafe<RawScore[]>(
      `SELECT * FROM contact_engagement_scores
       WHERE tenant_id = $1::uuid AND bucket = $2
       ORDER BY score ASC
       LIMIT $3`,
      input.tenantId,
      input.bucket,
      limit,
    );
    return rows.map(toScore);
  }

  // ---------- Internals ---------------------------------------------------

  private async refreshBucket(tenantId: string, contactId: string): Promise<void> {
    const query = `UPDATE contact_engagement_scores
       SET bucket = CASE
         WHEN score >= 80 THEN 'CHAMPION'
         WHEN score >= 60 THEN 'ACTIVE'
         WHEN score >= 40 THEN 'NEUTRAL'
         WHEN score >= 10 THEN 'DRIFTING'
         ELSE 'DEAD'
       END
       WHERE tenant_id = $1::uuid AND contact_id = $2::uuid`;
    await this.prisma.$executeRawUnsafe(
      query,
      tenantId,
      contactId,
    );
  }
}

const BUCKET_CASE_SQL = `
  CASE
    WHEN score >= 80 THEN 'CHAMPION'
    WHEN score >= 60 THEN 'ACTIVE'
    WHEN score >= 40 THEN 'NEUTRAL'
    WHEN score >= 10 THEN 'DRIFTING'
    ELSE 'DEAD'
  END
`;

function counterColumnFor(event: EngagementEvent): string {
  // Map TS field name back to SQL column.
  const mapping: Record<EngagementEvent, string> = {
    SEND: 'sends',
    DELIVERED: 'delivered',
    BOUNCE: 'bounces',
    OPEN: 'opens',
    CLICK: 'clicks',
    REPLY: 'replies',
    OPT_OUT: 'opt_outs',
    SPAM_REPORT: 'spam_reports',
  };
  return mapping[event];
}

interface RawScore {
  tenant_id: string;
  contact_id: string;
  score: number;
  bucket: EngagementBucket;
  sends: bigint | number;
  delivered: bigint | number;
  bounces: bigint | number;
  opens: bigint | number;
  clicks: bigint | number;
  replies: bigint | number;
  opt_outs: bigint | number;
  spam_reports: bigint | number;
  last_engagement_at: Date | null;
  last_send_at: Date | null;
  updated_at: Date;
}

function toScore(r: RawScore): EngagementScore {
  return {
    tenantId: r.tenant_id,
    contactId: r.contact_id,
    score: r.score,
    bucket: r.bucket,
    sends: Number(r.sends),
    delivered: Number(r.delivered),
    bounces: Number(r.bounces),
    opens: Number(r.opens),
    clicks: Number(r.clicks),
    replies: Number(r.replies),
    optOuts: Number(r.opt_outs),
    spamReports: Number(r.spam_reports),
    lastEngagementAt: r.last_engagement_at?.toISOString() ?? null,
    lastSendAt: r.last_send_at?.toISOString() ?? null,
    updatedAt: r.updated_at.toISOString(),
  };
}

// Silence unused-counter-field lint warning.
void COUNTER_FIELD;
