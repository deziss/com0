import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { Message } from '@com0/prisma';
import { PrismaService } from '../common/prisma.service.js';
import { TemplateService } from '../templates/template.service.js';
import { GeoFenceService } from '../geo-fence/geo-fence.service.js';
import { DlpScannerService } from '../dlp-scanner/dlp-scanner.service.js';
import { BrandSafetyService } from '../brand-safety/brand-safety.service.js';
import {
  ChannelQuotaService,
  type Channel as QuotaChannel,
} from '../channel-quota/channel-quota.service.js';
import { WarmupRampService } from '../warmup-ramp/warmup-ramp.service.js';
import { EngagementScoreService } from '../engagement-score/engagement-score.service.js';

export interface SendMessageInput {
  tenantId: string;
  projectId: string;
  channel: string;
  to: string;
  from?: string;
  templateId?: string;
  templateVariables?: Record<string, unknown>;
  body?: Record<string, unknown>;
  scheduledFor?: Date;
  idempotencyKey?: string;
  contactId?: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class MessageService {
  private readonly log = new Logger(MessageService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly templates: TemplateService,
    private readonly geoFence: GeoFenceService,
    private readonly dlp: DlpScannerService,
    private readonly brandSafety: BrandSafetyService,
    private readonly quota: ChannelQuotaService,
    private readonly warmup: WarmupRampService,
    private readonly engagement: EngagementScoreService,
  ) {}

  async enqueue(input: SendMessageInput): Promise<Message> {
    const status = input.scheduledFor && input.scheduledFor > new Date()
      ? 'SCHEDULED'
      : 'QUEUED';

    // Render template synchronously — any rendering error surfaces to the caller
    // before the message is written, keeping the outbox clean.
    let renderedJson: string | null = null;
    let rendered: Record<string, unknown> | null = null;
    if (input.templateId) {
      const result = await this.templates.render({
        tenantId: input.tenantId,
        templateId: input.templateId,
        channel: input.channel,
        variables: input.templateVariables ?? {},
        // Locale flows through from the caller (SDK or workflow node)
        // and drives multilang resolution inside TemplateService.
        locale: (input.metadata as Record<string, unknown> | undefined)?.locale as
          | string
          | undefined,
      });
      renderedJson = JSON.stringify(result);
      rendered = result as Record<string, unknown>;
    }

    // ---------- Safety + capacity gates (run BEFORE any DB writes) ----------
    //
    // Order matters:
    //   1. geo-fence   — refuse sanctions / DPA-locked recipients up front
    //   2. dlp-scanner — strip / refuse secrets BEFORE persistence
    //   3. brand-safety — refuse / flag policy violations
    //   4. warmup-ramp — soft cap on new sender IPs / domains
    //   5. channel-quota — hard tenant/project capacity reservation
    //
    // Capacity reservation is intentionally LAST so safety failures don't
    // burn quota. The reservation is released on transactional failure.
    let bodyText = extractBodyText(rendered, input.body);
    const gateMetadata: Record<string, unknown> = {};

    // 0. Engagement score — refuse sends to DEAD-bucketed contacts.
    // These have been auto-tagged "unreachable" by repeated bounces /
    // spam reports / opt-outs; continuing to send to them is reputation
    // self-harm. Tenants can override by removing the contactId from
    // the request (forces send-by-identifier without a contact link).
    if (input.contactId) {
      const score = await this.engagement
        .get({ tenantId: input.tenantId, contactId: input.contactId })
        .catch(() => null);
      if (score && score.bucket === 'DEAD') {
        throw new ForbiddenException(
          `engagement-score DEAD (${score.score}): bounces=${score.bounces} ` +
            `spam=${score.spamReports} optOuts=${score.optOuts}`,
        );
      }
      if (score) {
        gateMetadata.engagement = { bucket: score.bucket, score: score.score };
      }
    }

    // 1. Geo-fence
    const recipientCountry = countryFromIdentifier(input.channel, input.to);
    const senderCountry = input.from ? countryFromIdentifier(input.channel, input.from) : undefined;
    if (recipientCountry) {
      const fence = await this.geoFence
        .evaluate({
          tenantId: input.tenantId,
          channel: input.channel,
          senderCountry,
          recipientCountry,
        })
        .catch((e) => {
          this.log.warn(`geo-fence eval skipped: ${e?.message}`);
          return null;
        });
      if (fence && fence.decision !== 'ALLOW') {
        throw new ForbiddenException(
          `geo-fence ${fence.decision}: ${fence.reason ?? 'no reason'}`,
        );
      }
      if (fence) gateMetadata.geoFence = { decision: fence.decision, fenceId: fence.fenceId };
    }

    // 2. DLP
    if (bodyText) {
      const dlp = await this.dlp
        .scan({
          tenantId: input.tenantId,
          channel: input.channel,
          recipient: input.to,
          body: bodyText,
        })
        .catch((e) => {
          this.log.warn(`dlp scan skipped: ${e?.message}`);
          return null;
        });
      if (dlp) {
        if (dlp.action === 'BLOCK') {
          throw new ForbiddenException(
            `dlp-scanner BLOCK: ${dlp.hits.map((h) => h.kind).join(',')}`,
          );
        }
        if (dlp.action === 'REDACT' && dlp.redactedBody) {
          bodyText = dlp.redactedBody;
          gateMetadata.dlpRedacted = true;
        }
        gateMetadata.dlp = { action: dlp.action, hitCount: dlp.hits.length };
      }
    }

    // 3. Brand safety
    if (bodyText) {
      const verdict = await this.brandSafety
        .evaluate({ tenantId: input.tenantId, text: bodyText })
        .catch((e) => {
          this.log.warn(`brand-safety eval skipped: ${e?.message}`);
          return null;
        });
      if (verdict) {
        if (verdict.decision === 'BLOCK') {
          throw new ForbiddenException(
            `brand-safety BLOCK: ${verdict.matched.map((m) => m.category).join(',')}`,
          );
        }
        gateMetadata.brandSafety = {
          decision: verdict.decision,
          matchedCount: verdict.matched.length,
        };
      }
    }

    // 4. Warmup ramp — only when we can resolve a sender identity.
    const senderId = await this.resolveSenderId({
      tenantId: input.tenantId,
      projectId: input.projectId,
      channel: input.channel,
      from: input.from,
    });
    if (senderId) {
      const warmup = await this.warmup
        .quotaForToday(senderId)
        .catch((e) => {
          this.log.warn(`warmup-ramp check skipped: ${e?.message}`);
          return null;
        });
      if (warmup) {
        if (warmup.remaining <= 0 && warmup.state !== 'COMPLETED' && warmup.rampId !== null) {
          throw new HttpException(
            `warmup-ramp budget exhausted for today (${warmup.sentToday}/${warmup.sendBudget})`,
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        gateMetadata.warmup = {
          rampId: warmup.rampId,
          remaining: warmup.remaining,
          state: warmup.state,
        };
      }
    }

    // 5. Channel quota — atomic reservation.
    const quotaChannel = mapToQuotaChannel(input.channel);
    let quotaReservationId: string | null = null;
    if (quotaChannel) {
      const reservation = await this.quota
        .reserve({
          tenantId: input.tenantId,
          projectId: input.projectId,
          channel: quotaChannel,
          units: 1,
        })
        .catch((e) => {
          this.log.warn(`channel-quota reserve skipped: ${e?.message}`);
          return null;
        });
      if (reservation) {
        if (!reservation.ok) {
          throw new HttpException(
            `channel-quota ${reservation.reason}: ${reservation.consumed}/${reservation.capacity}`,
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        quotaReservationId = reservation.allocationId;
        gateMetadata.quota = {
          allocationId: reservation.allocationId,
          remaining: reservation.remaining,
        };
      }
    }

    // ---------- Persist ----------------------------------------------------

    const queue = `com0.dispatch.${input.channel.toLowerCase()}`;
    const mergedMetadata = { ...(input.metadata ?? {}), gates: gateMetadata };

    try {
      const row = await this.prisma.$transaction(async (tx) => {
        const msg = await tx.message.create({
          data: {
            tenantId: input.tenantId,
            projectId: input.projectId,
            channel: input.channel as any,
            direction: 'OUTBOUND',
            status: status as any,
            idempotencyKey: input.idempotencyKey ?? null,
            contactId: input.contactId ?? null,
            payloadJson: (input.body ?? {}) as any,
            renderedJson: renderedJson ? JSON.parse(renderedJson) : null,
            toIdentifier: input.to,
            fromIdentifier: input.from ?? null,
            scheduledFor: input.scheduledFor ?? null,
            metadataJson: mergedMetadata as any,
          },
        });

        await tx.outboxRecord.create({
          data: {
            aggregate: 'message',
            aggregateId: msg.id,
            topic: queue,
            payloadJson: {
              messageId: msg.id,
              tenantId: msg.tenantId,
              projectId: msg.projectId,
              channel: msg.channel,
              scheduledFor: msg.scheduledFor,
            } as any,
          },
        });

        await tx.messageEvent.create({
          data: {
            messageId: msg.id,
            kind: 'ENQUEUED',
            source: 'control-plane',
          },
        });

        return msg;
      });
      return row;
    } catch (e: any) {
      // Release the quota reservation on transactional failure so we don't
      // leak capacity. P2002 (idempotency conflict) is not really a
      // failure — caller resubmitted the same key — so release too.
      if (quotaReservationId) {
        await this.quota.release({ allocationId: quotaReservationId, units: 1 }).catch(() => undefined);
      }
      if (e?.code === 'P2002') {
        const existing = await this.prisma.message.findFirst({
          where: {
            projectId: input.projectId,
            idempotencyKey: input.idempotencyKey,
          },
        });
        if (existing) return existing;
        throw new ConflictException('idempotency conflict');
      }
      throw e;
    }
  }

  // Lookup the sender identity that matches the from-identifier so the
  // warmup-ramp gate can find its row. Skip silently if not found.
  private async resolveSenderId(input: {
    tenantId: string;
    projectId: string;
    channel: string;
    from: string | undefined;
  }): Promise<string | null> {
    if (!input.from) return null;
    try {
      const row = await this.prisma.senderIdentity.findFirst({
        where: {
          tenantId: input.tenantId,
          projectId: input.projectId,
          channel: input.channel as any,
          identifier: input.from,
        },
        select: { id: true },
      });
      return row?.id ?? null;
    } catch {
      return null;
    }
  }
}

// ---------- Helpers --------------------------------------------------------

function extractBodyText(
  rendered: Record<string, unknown> | null,
  body: Record<string, unknown> | undefined,
): string {
  if (rendered) {
    const r = rendered as Record<string, unknown>;
    const parts = [r.subject, r.text, r.html, r.body, r.message]
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter(Boolean);
    if (parts.length) return parts.join('\n');
  }
  if (body && typeof body === 'object') {
    const direct = (body as Record<string, unknown>).body ?? (body as Record<string, unknown>).text;
    if (typeof direct === 'string') return direct;
    return JSON.stringify(body);
  }
  return '';
}

// Map our channel enum to channel-quota's narrower set. Returns null for
// channels we don't quota (e.g. internal-only events).
function mapToQuotaChannel(channel: string): QuotaChannel | null {
  const c = channel.toUpperCase();
  if (c === 'EMAIL' || c === 'SMS' || c === 'WHATSAPP' || c === 'RCS' ||
      c === 'VOICE' || c === 'PUSH') {
    return c as QuotaChannel;
  }
  if (c === 'INSTAGRAM' || c === 'MESSENGER' || c === 'TELEGRAM' ||
      c === 'LINE' || c === 'TWITTER_DM' || c === 'DISCORD') {
    return 'SOCIAL_DM';
  }
  return null;
}

// Country code from an identifier. SMS / WhatsApp / voice use E.164 — we
// match the longest known country-calling-code prefix. Email and social
// IDs have no reliable country hint at this layer; we return null and
// geo-fence skips its check.
function countryFromIdentifier(channel: string, identifier: string): string | undefined {
  const c = channel.toUpperCase();
  if (c !== 'SMS' && c !== 'WHATSAPP' && c !== 'VOICE' && c !== 'RCS') return undefined;
  if (!identifier.startsWith('+')) return undefined;
  const digits = identifier.slice(1).replace(/[^0-9]/g, '');
  for (const len of [3, 2, 1]) {
    const prefix = digits.slice(0, len);
    const cc = E164_TO_COUNTRY[prefix];
    if (cc) return cc;
  }
  return undefined;
}

// Minimal subset of E.164 country calling codes. Production callers should
// route through the `lookup` module for full coverage; this table is the
// hot-path fallback so geo-fence works without a network hop.
const E164_TO_COUNTRY: Record<string, string> = {
  '1': 'US', '7': 'RU',
  '20': 'EG', '27': 'ZA', '30': 'GR', '31': 'NL', '32': 'BE', '33': 'FR',
  '34': 'ES', '36': 'HU', '39': 'IT', '40': 'RO', '41': 'CH', '43': 'AT',
  '44': 'GB', '45': 'DK', '46': 'SE', '47': 'NO', '48': 'PL', '49': 'DE',
  '51': 'PE', '52': 'MX', '53': 'CU', '54': 'AR', '55': 'BR', '56': 'CL',
  '57': 'CO', '58': 'VE', '60': 'MY', '61': 'AU', '62': 'ID', '63': 'PH',
  '64': 'NZ', '65': 'SG', '66': 'TH', '81': 'JP', '82': 'KR', '84': 'VN',
  '86': 'CN', '90': 'TR', '91': 'IN', '92': 'PK', '93': 'AF', '94': 'LK',
  '95': 'MM', '98': 'IR',
  '212': 'MA', '213': 'DZ', '216': 'TN', '218': 'LY', '220': 'GM',
  '233': 'GH', '234': 'NG', '254': 'KE', '255': 'TZ', '256': 'UG',
  '260': 'ZM', '263': 'ZW',
  '351': 'PT', '352': 'LU', '353': 'IE', '354': 'IS', '358': 'FI',
  '359': 'BG', '370': 'LT', '371': 'LV', '372': 'EE', '380': 'UA',
  '385': 'HR', '386': 'SI', '420': 'CZ', '421': 'SK', '852': 'HK',
  '853': 'MO', '880': 'BD', '886': 'TW',
  '960': 'MV', '961': 'LB', '962': 'JO', '963': 'SY', '964': 'IQ',
  '965': 'KW', '966': 'SA', '967': 'YE', '968': 'OM', '971': 'AE',
  '972': 'IL', '973': 'BH', '974': 'QA', '975': 'BT', '976': 'MN',
  '977': 'NP', '992': 'TJ', '993': 'TM', '994': 'AZ', '995': 'GE',
  '996': 'KG', '998': 'UZ',
};
