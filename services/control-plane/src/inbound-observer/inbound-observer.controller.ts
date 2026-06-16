// Inbound-receiver → control-plane fanout.
//
// Every inbound message that lands at the Go inbound-receiver service
// (SMS DLR webhook, WhatsApp incoming, email IMAP/SES, social DM) calls
// this endpoint exactly once after the message row is committed. The
// controller fans the event out to the four producer services that
// were previously dormant:
//
//   1. inbound-classifier — content × frequency × reputation verdict
//      that drives auto-spam routing in the agent inbox.
//   2. journey-timeline   — append-only `message.received` event on
//      the contact's chronological timeline.
//   3. csat-feedback      — when the body is a numeric reply to a
//      recent outbound CSAT/NPS survey, post the score automatically.
//   4. inbox-snooze       — if the conversation has a CUSTOMER_REPLY
//      snooze active, wake it.
//
// Same auth model as the AI-plane callback: shared bearer token
// (INBOUND_CALLBACK_TOKEN) since the inbound-receiver runs at a
// different trust boundary than tenant-facing routes.

import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { InboundClassifierService } from '../inbound-classifier/inbound-classifier.service.js';
import { JourneyTimelineService } from '../journey-timeline/journey-timeline.service.js';
import {
  CsatFeedbackService,
  type CsatKind,
  type SubmittedVia,
} from '../csat-feedback/csat-feedback.service.js';
import { InboxSnoozeService } from '../inbox-snooze/inbox-snooze.service.js';
import { OutOfOfficeService } from '../out-of-office/out-of-office.service.js';
import { ConsentService } from '../consent/consent.service.js';
import { SuppressionService } from '../suppression/suppression.service.js';
import { WorkflowRunsService } from '../workflows/runs/runs.service.js';

class ObservedInboundDto {
  @IsUUID() tenantId!: string;
  @IsUUID() projectId!: string;
  @IsUUID() messageId!: string;
  @IsOptional() @IsUUID() conversationId?: string;
  @IsOptional() @IsUUID() contactId?: string;
  @IsString() channel!: string;
  @IsString() fromIdentifier!: string;
  @IsString() body!: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

@ApiTags('inbound-observer')
@Controller('internal/inbound-observer')
export class InboundObserverController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly classifier: InboundClassifierService,
    private readonly journey: JourneyTimelineService,
    private readonly csat: CsatFeedbackService,
    private readonly snooze: InboxSnoozeService,
    private readonly ooo: OutOfOfficeService,
    private readonly consent: ConsentService,
    private readonly suppression: SuppressionService,
    private readonly workflows: WorkflowRunsService,
  ) {}

  @Post('observed')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Inbound-receiver reports an inbound message after it persisted. ' +
      'Fans out to inbound-classifier, journey-timeline, csat-feedback (when ' +
      'the body parses as a survey response), and inbox-snooze (CUSTOMER_REPLY ' +
      'wake). All four downstream calls are best-effort — a failure in any ' +
      'one is logged but does not block the others.',
  })
  async observed(
    @Headers('authorization') auth: string | undefined,
    @Body() dto: ObservedInboundDto,
  ) {
    assertInboundAuth(auth);

    const outcomes: Record<string, unknown> = {};

    // 1. Classifier — spam / abuse routing verdict.
    outcomes.classifier = await this.classifier
      .classify({
        tenantId: dto.tenantId,
        projectId: dto.projectId,
        fromIdentifier: dto.fromIdentifier,
        toIdentifier: '',
        body: dto.body,
        channel: dto.channel as 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS',
      })
      .catch((e) => ({ skipped: true, reason: e?.message ?? 'unknown' }));

    // 2. Journey timeline — durable per-contact event.
    if (dto.contactId) {
      await this.journey
        .record({
          tenantId: dto.tenantId,
          projectId: dto.projectId,
          contactId: dto.contactId,
          kind: 'message.received',
          sourceType: 'Message',
          sourceId: dto.messageId,
          channel: dto.channel,
          payload: {
            from: dto.fromIdentifier,
            snippet: dto.body.slice(0, 280),
            ...(dto.metadata ?? {}),
          },
          severity: 'INFO',
        })
        .catch((e) => {
          outcomes.journey = { skipped: true, reason: e?.message ?? 'unknown' };
        });
      outcomes.journey ??= { recorded: true };
    }

    // 3. CSAT auto-detect — body is a number reply to a recent survey?
    if (dto.conversationId) {
      const csat = await this.maybeRecordCsat({
        tenantId: dto.tenantId,
        projectId: dto.projectId,
        conversationId: dto.conversationId,
        channel: dto.channel,
        body: dto.body,
      }).catch((e) => ({ skipped: true, reason: e?.message ?? 'unknown' }));
      outcomes.csat = csat;
    }

    // 4. Inbox-snooze wake on customer reply.
    if (dto.conversationId) {
      const woke = await this.snooze
        .wakeOnReply({ conversationId: dto.conversationId })
        .catch(() => null);
      outcomes.snooze = woke ? { woke: true, snoozeId: woke.id } : { woke: false };
    }

    // 5. Out-of-office auto-reply. Checks today's business hours +
    // project holiday calendar; respects the per-config dedupe window so
    // a chatty customer mid-OOO doesn't get spammed with the same canned
    // reply. The reply itself is dispatched through the messaging
    // pipeline by the caller — we only stamp the recordSend marker
    // here so dedupe is honored regardless of how the reply lands.
    if (dto.conversationId) {
      const ooo = await this.ooo
        .evaluate({
          tenantId: dto.tenantId,
          projectId: dto.projectId,
          channel: dto.channel,
          conversationId: dto.conversationId,
        })
        .catch((e) => ({ shouldRespond: false, reason: null, body: null, templateId: null, configId: null, _err: e?.message }));
      if (ooo.shouldRespond && ooo.configId) {
        await this.ooo
          .recordSend({
            configId: ooo.configId,
            conversationId: dto.conversationId,
            reason: ooo.reason!,
          })
          .catch(() => undefined);
        outcomes.ooo = {
          shouldRespond: true,
          reason: ooo.reason,
          templateId: ooo.templateId,
          body: ooo.body,
        };
      } else {
        outcomes.ooo = { shouldRespond: false };
      }
    }

    // 6. STOP / UNSUBSCRIBE keyword detection — revoke consent + suppress.
    const STOP_KEYWORDS = /^(stop|unsubscribe|opt[\s-]?out|cancel|end|quit|remove)\b/i;
    if (dto.body && STOP_KEYWORDS.test(dto.body.trim())) {
      const suppressed = await this.suppression
        .add(dto.tenantId, dto.projectId, {
          channel: dto.channel,
          identifier: dto.fromIdentifier,
          reason: 'INBOUND_STOP',
          source: 'inbound-keyword',
        })
        .catch(() => undefined);
      let revoked: unknown = undefined;
      if (dto.contactId) {
        revoked = await this.consent
          .revokeAll(dto.projectId, dto.contactId, 'INBOUND_STOP')
          .catch(() => undefined);
      }
      if (dto.contactId) {
        await this.workflows
          .fireForEvent({
            tenantId: dto.tenantId,
            projectId: dto.projectId,
            eventKind: 'message.opt_out',
            payload: {
              contactId: dto.contactId,
              channel: dto.channel,
              messageId: dto.messageId,
              reason: 'INBOUND_STOP',
            },
          })
          .catch(() => undefined);
      }
      outcomes.stopKeyword = {
        matched: true,
        suppressed: Boolean(suppressed),
        consentRevoked: revoked ?? null,
      };
    }

    // 7. Workflow fan-out — every inbound message fires `message.received` so
    // published workflows triggering on inbound can run (auto-reply, routing,
    // tagging). Distinct eventKind from the `message.opt_out` fired above, so a
    // STOP message correctly emits both. Best-effort — never blocks the ack.
    void this.workflows
      .fireForEvent({
        tenantId: dto.tenantId,
        projectId: dto.projectId,
        eventKind: 'message.received',
        payload: {
          messageId: dto.messageId,
          channel: dto.channel,
          conversationId: dto.conversationId,
          contactId: dto.contactId,
          from: dto.fromIdentifier,
          snippet: dto.body.slice(0, 280),
        },
      })
      .catch(() => undefined);

    return { observed: true, outcomes };
  }

  // CSAT/NPS auto-detection. We look for a number in the body and pair it
  // with the most recent outbound survey-prompt event on this conversation
  // within the last 24 hours. If found, submit the score.
  //
  // The detection is deliberately conservative: requires an outbound
  // template tagged 'csat'/'nps' in metadata.csatPrompt within 24h, and
  // refuses if the body has more than 40 chars (avoid mis-tagging
  // freeform messages that happen to start with a number).
  private async maybeRecordCsat(input: {
    tenantId: string;
    projectId: string;
    conversationId: string;
    channel: string;
    body: string;
  }): Promise<Record<string, unknown>> {
    const trimmed = input.body.trim();
    if (trimmed.length > 40) return { skipped: true, reason: 'body_too_long' };
    const match = trimmed.match(/^(\d{1,2})\b/);
    if (!match) return { skipped: true, reason: 'no_leading_number' };
    const score = Number(match[1]);

    type PromptRow = {
      id: string;
      payloadJson: any;
      createdAt: Date;
    };
    const prompts = await this.prisma.$queryRawUnsafe<PromptRow[]>(
      `SELECT id, payload_json AS "payloadJson", created_at AS "createdAt"
       FROM messages
       WHERE conversation_id = $1::uuid
         AND direction = 'OUTBOUND'
         AND created_at > now() - interval '24 hours'
         AND (payload_json ? 'csatPrompt' OR payload_json -> 'tags' ? 'csat'
              OR payload_json -> 'tags' ? 'nps')
       ORDER BY created_at DESC
       LIMIT 1`,
      input.conversationId,
    );
    const prompt = prompts[0];
    if (!prompt) return { skipped: true, reason: 'no_recent_survey' };
    const kind: CsatKind =
      (prompt.payloadJson as Record<string, unknown> | null)?.csatPrompt === 'nps' ||
      ((prompt.payloadJson?.tags as string[] | undefined)?.includes('nps') ?? false)
        ? 'NPS'
        : 'CSAT';

    if (kind === 'CSAT' && (score < 1 || score > 5)) {
      return { skipped: true, reason: 'csat_score_out_of_range', score };
    }
    if (kind === 'NPS' && (score < 0 || score > 10)) {
      return { skipped: true, reason: 'nps_score_out_of_range', score };
    }

    const responseSeconds = Math.floor((Date.now() - prompt.createdAt.getTime()) / 1000);
    const submittedVia: SubmittedVia = mapSubmittedVia(input.channel);
    try {
      const response = await this.csat.submit({
        tenantId: input.tenantId,
        projectId: input.projectId,
        conversationId: input.conversationId,
        channel: input.channel,
        kind,
        score,
        submittedVia,
        responseSeconds,
      });
      return { recorded: true, kind, score, responseId: response.id };
    } catch (err: any) {
      // ConflictException = duplicate response. Surface but don't fail.
      return { skipped: true, reason: err?.message ?? 'unknown' };
    }
  }
}

function assertInboundAuth(auth: string | undefined): void {
  const expected = process.env.INBOUND_CALLBACK_TOKEN ?? 'dev-inbound-callback-token';
  if (!auth || auth !== `Bearer ${expected}`) {
    throw new UnauthorizedException('invalid inbound callback token');
  }
}

function mapSubmittedVia(channel: string): SubmittedVia {
  const c = channel.toUpperCase();
  if (c === 'EMAIL') return 'EMAIL';
  if (c === 'VOICE' || c === 'IVR') return 'VOICE_DTMF';
  if (
    c === 'SMS' ||
    c === 'WHATSAPP' ||
    c === 'RCS' ||
    c === 'INSTAGRAM' ||
    c === 'MESSENGER' ||
    c === 'TELEGRAM' ||
    c === 'LINE'
  ) {
    return 'SMS';
  }
  return 'IN_APP';
}
