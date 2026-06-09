import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import {
  EngagementScoreService,
  type EngagementEvent,
} from '../engagement-score/engagement-score.service.js';
import { JourneyTimelineService } from '../journey-timeline/journey-timeline.service.js';
import { WorkflowRunsService } from '../workflows/runs/runs.service.js';

const HARD_BOUNCE_SUBTYPES = ['GENERAL', 'NOEMAIL', 'SUPPRESSED'];
const AUTO_SUPPRESS_ON = new Set(['HARD_BOUNCE', 'COMPLAINT', 'SPAM_REPORT']);

// Map the provider's bounce event_type vocabulary onto engagement-score's
// signed event vocabulary. Returns null for events that don't map (e.g.
// transient soft-bounces — those don't tank the score).
function mapToEngagementEvent(eventType: string): EngagementEvent | null {
  switch (eventType) {
    case 'BOUNCE':
    case 'HARD_BOUNCE':
      return 'BOUNCE';
    case 'COMPLAINT':
    case 'SPAM_REPORT':
      return 'SPAM_REPORT';
    case 'OPT_OUT':
    case 'UNSUBSCRIBE':
      return 'OPT_OUT';
    case 'DELIVERY':
    case 'DELIVERED':
      return 'DELIVERED';
    default:
      return null;
  }
}

@Injectable()
export class BounceHandlerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engagement: EngagementScoreService,
    private readonly journey: JourneyTimelineService,
    private readonly workflows: WorkflowRunsService,
  ) {}

  // ── Ingest ────────────────────────────────────────────────────────────────

  async processEvent(projectId: string, tenantId: string, input: {
    provider: string; providerEventId?: string; eventType: string;
    bounceType?: string; bounceSubtype?: string; recipient: string;
    diagnosticCode?: string; feedbackType?: string; messageId?: string;
    rawPayload?: Record<string, any>;
  }) {
    const [event] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO email_bounce_events
         (project_id, tenant_id, message_id, provider, provider_event_id, event_type,
          bounce_type, bounce_subtype, recipient, diagnostic_code, feedback_type, raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
       RETURNING id, event_type, bounce_type, bounce_subtype, recipient`,
      projectId, tenantId, input.messageId ?? null, input.provider,
      input.providerEventId ?? null, input.eventType,
      input.bounceType ?? null, input.bounceSubtype ?? null,
      input.recipient.toLowerCase(), input.diagnosticCode ?? null,
      input.feedbackType ?? null,
      JSON.stringify(input.rawPayload ?? {}),
    );

    const suppressionReason = this._suppressionReason(event);
    if (suppressionReason) {
      await this._addToSuppression(tenantId, event.recipient, suppressionReason, event.id);
    }

    // Bump engagement score for the affected contact.
    // BOUNCE → -8, COMPLAINT / SPAM_REPORT → -80. Best-effort: skip if
    // we can't resolve the contact from messageId or recipient.
    const engagementEvent = mapToEngagementEvent(event.event_type);
    if (engagementEvent) {
      await this._bumpEngagement({
        tenantId,
        messageId: input.messageId,
        recipient: input.recipient,
        event: engagementEvent,
      }).catch(() => undefined);
    }

    await this._emitJourneyEvent({
      projectId,
      tenantId,
      messageId: input.messageId,
      recipient: input.recipient,
      eventType: event.event_type,
      bounceCode: input.diagnosticCode ?? event.bounce_subtype ?? event.bounce_type,
    }).catch(() => undefined);

    // Bump bounce-rate bucket (15-min window)
    const domain = event.recipient.split('@')[1] ?? 'unknown';
    const bucket = new Date(Math.floor(Date.now() / 900_000) * 900_000).toISOString();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_bounce_rate_buckets (domain, tenant_id, bucket_start, sends, bounces, complaints)
       VALUES ($1,$2,$3,0,
         CASE WHEN $4 = 'BOUNCE' THEN 1 ELSE 0 END,
         CASE WHEN $4 IN ('COMPLAINT','SPAM_REPORT') THEN 1 ELSE 0 END)
       ON CONFLICT (domain, tenant_id, bucket_start) DO UPDATE
         SET bounces    = email_bounce_rate_buckets.bounces
                       + CASE WHEN $4 = 'BOUNCE' THEN 1 ELSE 0 END,
             complaints = email_bounce_rate_buckets.complaints
                       + CASE WHEN $4 IN ('COMPLAINT','SPAM_REPORT') THEN 1 ELSE 0 END`,
      domain, tenantId, bucket, input.eventType,
    );
    return event;
  }

  private _suppressionReason(event: any): string | null {
    if (event.event_type === 'BOUNCE' && HARD_BOUNCE_SUBTYPES.includes(event.bounce_subtype)) {
      return 'HARD_BOUNCE';
    }
    if (AUTO_SUPPRESS_ON.has(event.event_type)) {
      return event.event_type === 'BOUNCE' ? null : event.event_type;
    }
    return null;
  }

  private async _addToSuppression(tenantId: string, email: string, reason: string, sourceEventId: string) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_suppression_entries (tenant_id, email, reason, source_event_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, email) WHERE removed_at IS NULL DO NOTHING`,
      tenantId, email, reason, sourceEventId,
    );
  }

  // ── Suppression list ──────────────────────────────────────────────────────

  async isSuppressed(tenantId: string, email: string): Promise<boolean> {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM email_suppression_entries
        WHERE tenant_id = $1 AND email = $2
          AND removed_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())
        LIMIT 1`,
      tenantId, email.toLowerCase(),
    );
    return !!row;
  }

  async addManualSuppression(tenantId: string, email: string, expiresAt?: Date) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO email_suppression_entries (tenant_id, email, reason, expires_at)
       VALUES ($1,$2,'MANUAL',$3)
       ON CONFLICT (tenant_id, email) WHERE removed_at IS NULL
       DO UPDATE SET expires_at = EXCLUDED.expires_at
       RETURNING *`,
      tenantId, email.toLowerCase(), expiresAt ?? null,
    );
    return row;
  }

  async removeSuppression(tenantId: string, email: string, reason: string) {
    await this.prisma.$executeRawUnsafe(
      `UPDATE email_suppression_entries
          SET removed_at = now(), removed_reason = $3
        WHERE tenant_id = $1 AND email = $2 AND removed_at IS NULL`,
      tenantId, email.toLowerCase(), reason,
    );
  }

  async listSuppressions(tenantId: string, opts: { limit?: number; offset?: number } = {}) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, email, reason, added_at, expires_at
         FROM email_suppression_entries
        WHERE tenant_id = $1 AND removed_at IS NULL
          AND (expires_at IS NULL OR expires_at > now())
        ORDER BY added_at DESC LIMIT $2 OFFSET $3`,
      tenantId, opts.limit ?? 100, opts.offset ?? 0,
    );
  }

  // ── Analytics ─────────────────────────────────────────────────────────────

  async bounceRateStats(tenantId: string, domain: string, windowHours = 24) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT
         SUM(sends)      AS sends,
         SUM(bounces)    AS bounces,
         SUM(complaints) AS complaints,
         CASE WHEN SUM(sends) > 0
              THEN ROUND(SUM(bounces)::numeric / SUM(sends) * 100, 2)
              ELSE 0 END AS bounce_rate_pct,
         CASE WHEN SUM(sends) > 0
              THEN ROUND(SUM(complaints)::numeric / SUM(sends) * 100, 2)
              ELSE 0 END AS complaint_rate_pct
         FROM email_bounce_rate_buckets
        WHERE tenant_id = $1
          AND ($2::text IS NULL OR domain = $2)
          AND bucket_start >= now() - ($3 || ' hours')::interval`,
      tenantId, domain || null, String(windowHours),
    );
    return row;
  }

  async recentBounceEvents(projectId: string, limit = 50) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, event_type, bounce_type, bounce_subtype, recipient,
              diagnostic_code, provider, processed_at
         FROM email_bounce_events
        WHERE project_id = $1
        ORDER BY processed_at DESC LIMIT $2`,
      projectId, limit,
    );
  }

  // ── Cron: record send counts for bounce rate denominator ─────────────────

  // Resolve a contact from the inbound bounce envelope and apply the
  // engagement-score delta. Prefers messageId → message.contactId; falls
  // back to a recipient-email contact lookup so postmark/SES feedback-
  // only events still hit the score.
  private async _bumpEngagement(input: {
    tenantId: string;
    messageId: string | undefined;
    recipient: string;
    event: EngagementEvent;
  }): Promise<void> {
    let contactId: string | null = null;
    if (input.messageId) {
      const rows = await this.prisma.$queryRawUnsafe<
        { contactId: string | null }[]
      >(
        `SELECT contact_id AS "contactId" FROM messages WHERE id = $1::uuid`,
        input.messageId,
      );
      contactId = rows[0]?.contactId ?? null;
    }
    if (!contactId) {
      const rows = await this.prisma.$queryRawUnsafe<
        { id: string }[]
      >(
        `SELECT id FROM contacts
         WHERE tenant_id = $1::uuid AND lower(email) = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        input.tenantId,
        input.recipient.toLowerCase(),
      );
      contactId = rows[0]?.id ?? null;
    }
    if (!contactId) return;
    await this.engagement.recordEvent({
      tenantId: input.tenantId,
      contactId,
      event: input.event,
    });
  }

  private async _emitJourneyEvent(input: {
    projectId: string;
    tenantId: string;
    messageId: string | undefined;
    recipient: string;
    eventType: string;
    bounceCode: string | null | undefined;
  }): Promise<void> {
    let kind: string;
    switch (input.eventType) {
      case 'COMPLAINT':
      case 'SPAM_REPORT':
        kind = 'message.complaint';
        break;
      case 'OPT_OUT':
      case 'UNSUBSCRIBE':
        kind = 'message.opt_out';
        break;
      case 'BOUNCE':
      case 'HARD_BOUNCE':
        kind = 'message.bounced';
        break;
      case 'DELIVERY':
      case 'DELIVERED':
        kind = 'message.delivered';
        break;
      default:
        return;
    }
    let contactId: string | null = null;
    let channel: string | null = null;
    if (input.messageId) {
      const rows = await this.prisma.$queryRawUnsafe<
        { contactId: string | null; channel: string | null }[]
      >(
        `SELECT contact_id AS "contactId", channel FROM messages WHERE id = $1::uuid`,
        input.messageId,
      );
      contactId = rows[0]?.contactId ?? null;
      channel = rows[0]?.channel ?? null;
    }
    if (!contactId) {
      const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM contacts
         WHERE tenant_id = $1::uuid AND lower(email) = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        input.tenantId,
        input.recipient.toLowerCase(),
      );
      contactId = rows[0]?.id ?? null;
    }
    if (!contactId) return;
    await this.journey.record({
      tenantId: input.tenantId,
      projectId: input.projectId,
      contactId,
      kind,
      severity: kind === 'message.delivered' ? 'INFO' : 'WARNING',
      channel: channel ?? 'email',
      sourceType: input.messageId ? 'message' : undefined,
      sourceId: input.messageId,
      payload: {
        channel: channel ?? 'email',
        messageId: input.messageId ?? null,
        bounceCode: input.bounceCode ?? null,
        eventType: input.eventType,
      },
    });

    // Fan the same event into any PUBLISHED workflow that subscribes to it.
    // Best-effort: a workflow-fire failure must never break bounce ingest.
    await this.workflows
      .fireForEvent({
        tenantId: input.tenantId,
        projectId: input.projectId,
        eventKind: kind,
        payload: {
          contactId,
          channel: channel ?? 'email',
          messageId: input.messageId ?? null,
          recipient: input.recipient,
          eventType: input.eventType,
          bounceCode: input.bounceCode ?? null,
        },
      })
      .catch(() => undefined);
  }

  async recordSends(tenantId: string, domain: string, count: number) {
    const bucket = new Date(Math.floor(Date.now() / 900_000) * 900_000).toISOString();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_bounce_rate_buckets (domain, tenant_id, bucket_start, sends)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (domain, tenant_id, bucket_start)
       DO UPDATE SET sends = email_bounce_rate_buckets.sends + EXCLUDED.sends`,
      domain, tenantId, bucket, count,
    );
  }
}
