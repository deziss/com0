// Email open + click tracking.
//
// Two surfaces:
//
//   • Open pixel — a 1x1 transparent GIF served at /v1/track/open/:token.
//     Inserted as `<img src="…/track/open/<token>.gif">` at the bottom
//     of every HTML email by the renderer. Apple Mail Privacy Protection
//     pre-fetches it, which inflates open rates — we tag those events
//     so the dashboard can decide whether to count them.
//
//   • Click rewrite — every `<a href="…">` in the rendered HTML is
//     wrapped to /v1/track/click/:token?u=<original-base64url>.
//     The redirect handler validates the signature, fires a CLICKED
//     event, and 302s to the original URL.
//
// Tokens are HMAC-signed envelopes containing (messageId, recipient
// hash). We never put the recipient identifier in the URL plaintext —
// that would leak email addresses to anyone who logs the URL on the way
// out.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { EngagementScoreService } from '../engagement-score/engagement-score.service.js';
import { JourneyTimelineService } from '../journey-timeline/journey-timeline.service.js';
import { WorkflowRunsService } from '../workflows/runs/runs.service.js';

const TOKEN_SECRET = process.env.EMAIL_TRACKING_SECRET ?? 'dev-tracking-secret';
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

interface TokenClaims {
  m: string;     // messageId
  k: 'open' | 'click';
  iat: number;
}

@Injectable()
export class EmailTrackingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engagement: EngagementScoreService,
    private readonly journey: JourneyTimelineService,
    private readonly workflows: WorkflowRunsService,
  ) {}

  // ---------- Token issuance (used by the renderer) ----------------------

  signOpen(messageId: string): string {
    return this.sign({ m: messageId, k: 'open', iat: Math.floor(Date.now() / 1000) });
  }

  signClick(messageId: string): string {
    return this.sign({ m: messageId, k: 'click', iat: Math.floor(Date.now() / 1000) });
  }

  // Wrap a single <a href> URL inside our redirect. Used by the email
  // renderer post-template substitution. Idempotent on already-wrapped
  // URLs so re-rendering doesn't double-wrap.
  wrapClickUrl(messageId: string, target: string, baseUrl: string): string {
    if (target.startsWith('mailto:') || target.startsWith('tel:') || target.startsWith('#')) {
      return target;
    }
    const token = this.signClick(messageId);
    const u = Buffer.from(target, 'utf8').toString('base64url');
    return `${baseUrl.replace(/\/$/, '')}/v1/track/click/${token}?u=${u}`;
  }

  // Walk an HTML string and rewrite every href. Conservative: only
  // touches <a href="..."> attributes, leaves CSS / images alone.
  rewriteHtml(messageId: string, html: string, baseUrl: string): string {
    return html.replace(/(<a\b[^>]*\bhref=)(["'])([^"']+)\2/gi, (_match, prefix, quote, href) => {
      const wrapped = this.wrapClickUrl(messageId, href, baseUrl);
      return `${prefix}${quote}${wrapped}${quote}`;
    });
  }

  // ---------- Open pixel handler ----------------------------------------

  async handleOpen(token: string, userAgent: string | undefined): Promise<Buffer> {
    let claims: TokenClaims;
    try {
      claims = this.verify(token);
    } catch {
      // Always return the GIF — failing closed leaks "this token was
      // invalid" to the recipient's mail client, which is operator
      // diagnostic noise the customer doesn't need to see.
      return TRANSPARENT_GIF;
    }
    if (claims.k !== 'open') return TRANSPARENT_GIF;
    const isPreloader = isLikelyPreloader(userAgent);
    await this.recordEvent(claims.m, 'READ', { source: isPreloader ? 'mail-preloader' : 'recipient', userAgent });
    return TRANSPARENT_GIF;
  }

  // ---------- Click redirect handler ------------------------------------

  async handleClick(token: string, encodedUrl: string): Promise<{ redirectTo: string }> {
    const claims = this.verify(token);
    if (claims.k !== 'click') throw new BadRequestException('not a click token');
    if (!encodedUrl) throw new BadRequestException('missing target url');
    let target: string;
    try {
      target = Buffer.from(encodedUrl, 'base64url').toString('utf8');
    } catch {
      throw new BadRequestException('malformed target url');
    }
    if (!/^https?:\/\//.test(target)) {
      // Reject schemes other than http(s) — protects against
      // javascript:/data:/file: payloads that someone smuggled into a
      // template.
      throw new BadRequestException('only http(s) targets are redirectable');
    }
    await this.recordEvent(claims.m, 'CLICKED', { url: target });
    return { redirectTo: target };
  }

  // ---------- Internals -------------------------------------------------

  private sign(claims: TokenClaims): string {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  private verify(token: string): TokenClaims {
    if (!token.includes('.')) throw new BadRequestException('malformed tracking token');
    const [payload, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
    if (
      expected.length !== sig.length ||
      !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig))
    ) {
      throw new BadRequestException('invalid tracking signature');
    }
    let claims: TokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new BadRequestException('malformed claims');
    }
    if (!claims.m || !claims.k || !claims.iat) throw new BadRequestException('missing claims');
    // Tokens older than 90 days are stale — accept them but the client
    // can decide whether to count the event.
    return claims;
  }

  // Persist the event onto the messages timeline. Idempotent on
  // (messageId, kind) per minute so accidental refreshes don't inflate
  // counters.
  private async recordEvent(
    messageId: string,
    kind: 'READ' | 'CLICKED',
    details: Record<string, unknown>,
  ): Promise<void> {
    try {
      const recentDup = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM message_events
         WHERE message_id = $1::uuid AND kind = $2
           AND occurred_at > now() - interval '60 seconds'
         LIMIT 1`,
        messageId,
        kind,
      );
      if (recentDup.length > 0) return;

      // Fetch tenant/project context needed for the partitioned table.
      const ctx = await this.prisma.$queryRawUnsafe<
        { tenant_id: string; project_id: string }[]
      >(
        `SELECT tenant_id, project_id FROM messages WHERE id = $1::uuid LIMIT 1`,
        messageId,
      );
      const { tenant_id = null, project_id = null } = ctx[0] ?? {};

      await this.prisma.$executeRawUnsafe(
        `INSERT INTO message_events (message_id, tenant_id, project_id, kind, source, details_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'tracker', $5::jsonb)`,
        messageId,
        tenant_id,
        project_id,
        kind,
        JSON.stringify(details),
      );
      // Mirror the readAt field on the Message itself for cheap reads.
      if (kind === 'READ') {
        await this.prisma.$executeRawUnsafe(
          `UPDATE messages SET read_at = COALESCE(read_at, now()), status = 'READ'
           WHERE id = $1::uuid AND status NOT IN ('FAILED','CANCELLED')`,
          messageId,
        );
      }

      // Bump the recipient's engagement score. Best-effort: skip silently
      // for tracking pixels fetched without a contact-linked message
      // (e.g. transactional sends to ad-hoc addresses).
      await this.bumpEngagement(messageId, kind === 'READ' ? 'OPEN' : 'CLICK')
        .catch(() => undefined);
    } catch {
      // Tracking is best-effort; never break the recipient's email
      // client because of a write failure on our side.
    }
  }

  // Map message → (tenantId, contactId) and bump the engagement score.
  // Pre-loader OPENs still count — the engagement model already treats
  // OPEN as a weak signal (+3) compared to CLICK (+5) and REPLY (+10).
  private async bumpEngagement(
    messageId: string,
    event: 'OPEN' | 'CLICK',
  ): Promise<void> {
    const rows = await this.prisma.$queryRawUnsafe<
      { tenantId: string; projectId: string | null; contactId: string | null }[]
    >(
      `SELECT tenant_id AS "tenantId", project_id AS "projectId", contact_id AS "contactId" FROM messages WHERE id = $1::uuid`,
      messageId,
    );
    const row = rows[0];
    if (!row || !row.contactId) return;
    await this.engagement.recordEvent({
      tenantId: row.tenantId,
      contactId: row.contactId,
      event,
    });
    if (row.projectId) {
      await this.journey
        .record({
          tenantId: row.tenantId,
          projectId: row.projectId,
          contactId: row.contactId,
          kind: event === 'OPEN' ? 'message.opened' : 'message.clicked',
          sourceType: 'message',
          sourceId: messageId,
          channel: 'email',
          severity: 'INFO',
          payload: { messageId, event },
        })
        .catch(() => undefined);

      await this.workflows
        .fireForEvent({
          tenantId: row.tenantId,
          projectId: row.projectId,
          eventKind: event === 'OPEN' ? 'message.opened' : 'message.clicked',
          payload: {
            contactId: row.contactId,
            channel: 'email',
            messageId,
            event,
          },
        })
        .catch(() => undefined);
    }
  }
}

// Apple's MPP, Gmail's image proxy, and various corporate scanners all
// load tracking pixels eagerly without a real human ever opening the
// email. We tag those so the dashboard can show the unfiltered rate
// alongside the noisy rate.
function isLikelyPreloader(ua: string | undefined): boolean {
  if (!ua) return false;
  const lower = ua.toLowerCase();
  return (
    lower.includes('mail-privacy') ||
    lower.includes('googleimageproxy') ||
    lower.includes('outlook-iossvc') ||
    lower.includes('proofpoint') ||
    lower.includes('mimecast') ||
    lower.includes('bot/') ||
    lower.includes('barracuda')
  );
}
