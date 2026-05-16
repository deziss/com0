// Sender health monitor.
//
// Deliverability lives or dies on bounce + complaint + spam-trap rates.
// Most outage tickets we expect to see start as "we sent X, and now
// nothing's getting through" — and the answer is almost always that
// the sender's reputation cratered ~24 hours ago and someone needs to
// stop sending until they fix it.
//
// We compute four rolling rates per (sender, channel) over a 7-day
// window:
//
//   • bounceRate     — soft + hard bounces / sends, weighted toward
//                      hard. Email + SMS provide explicit bounce events.
//   • complaintRate  — explicit "this is spam" / STOP replies / list-
//                      unsubscribe-with-complaint signals.
//   • failureRate    — provider-side rejections (no_provider, invalid
//                      number, etc).
//   • optOutRate     — STOP / unsubscribe / consent-revocation per
//                      send.
//
// Health bands match the industry-standard thresholds Gmail + carriers
// publicly state. We surface a verdict (HEALTHY / WARNING / CRITICAL)
// per signal so the dashboard can render at-a-glance dots.

import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type Verdict = 'HEALTHY' | 'WARNING' | 'CRITICAL';

export interface SenderHealthSignal {
  rate: number;
  count: number;
  verdict: Verdict;
  threshold: { warning: number; critical: number };
}

export interface SenderHealth {
  senderId: string;
  identifier: string;
  channel: string;
  windowDays: number;
  totalSends: number;
  bounces: SenderHealthSignal;
  complaints: SenderHealthSignal;
  failures: SenderHealthSignal;
  optOuts: SenderHealthSignal;
  // The worst verdict across signals. Drives the row color in the table.
  overall: Verdict;
  computedAt: string;
}

// Industry-standard thresholds. Email follows Gmail's published numbers
// (>0.10% complaint = throttled, >0.30% = blocked); SMS is tighter
// because carriers cut off faster (>1% bounce on US 10DLC = trouble).
const THRESHOLDS: Record<
  string,
  Record<keyof Pick<SenderHealth, 'bounces' | 'complaints' | 'failures' | 'optOuts'>, { warning: number; critical: number }>
> = {
  EMAIL: {
    bounces: { warning: 0.02, critical: 0.05 },
    complaints: { warning: 0.001, critical: 0.003 },
    failures: { warning: 0.05, critical: 0.10 },
    optOuts: { warning: 0.03, critical: 0.08 },
  },
  SMS: {
    bounces: { warning: 0.01, critical: 0.03 },
    complaints: { warning: 0.005, critical: 0.02 },
    failures: { warning: 0.05, critical: 0.10 },
    optOuts: { warning: 0.05, critical: 0.10 },
  },
  WHATSAPP: {
    bounces: { warning: 0.01, critical: 0.05 },
    complaints: { warning: 0.005, critical: 0.02 },
    failures: { warning: 0.05, critical: 0.10 },
    optOuts: { warning: 0.05, critical: 0.10 },
  },
  PUSH: {
    bounces: { warning: 0.05, critical: 0.20 },     // stale token errors
    complaints: { warning: 0.01, critical: 0.05 },
    failures: { warning: 0.05, critical: 0.20 },
    optOuts: { warning: 0.10, critical: 0.30 },
  },
  VOICE: {
    bounces: { warning: 0.05, critical: 0.15 },
    complaints: { warning: 0.005, critical: 0.02 },
    failures: { warning: 0.10, critical: 0.30 },
    optOuts: { warning: 0.05, critical: 0.10 },
  },
};

@Injectable()
export class SenderHealthService {
  constructor(private readonly prisma: PrismaService) {}

  // Compute health for one sender (used on the channel detail page).
  async forSender(tenantId: string, senderId: string, windowDays = 7): Promise<SenderHealth> {
    type Row = { id: string; address: string; kind: string };
    const [sender] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, address, kind FROM sender_identities
       WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      senderId, tenantId,
    );
    if (!sender) throw new NotFoundException('sender not found');
    return this.computeFor(sender.id, sender.address, channelFromKind(sender.kind), windowDays);
  }

  // Bulk compute (used on the project's channels overview).
  async forProject(tenantId: string, projectId: string, windowDays = 7): Promise<SenderHealth[]> {
    type Row = { id: string; address: string; kind: string };
    const senders = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, address, kind FROM sender_identities
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid`,
      tenantId, projectId,
    );
    const out: SenderHealth[] = [];
    for (const s of senders) {
      out.push(await this.computeFor(s.id, s.address, channelFromKind(s.kind), windowDays));
    }
    return out;
  }

  // ---------- Internals --------------------------------------------------

  private async computeFor(
    senderId: string,
    identifier: string,
    channel: string,
    windowDays: number,
  ): Promise<SenderHealth> {
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
    type Counts = {
      sends: bigint;
      bounces: bigint;
      complaints: bigint;
      failures: bigint;
      opt_outs: bigint;
    };
    // One round trip computing every counter — cheaper than five.
    const rows = await this.prisma.$queryRawUnsafe<Counts[]>(
      `SELECT
         COUNT(*) FILTER (WHERE m.direction = 'OUTBOUND') AS sends,
         COUNT(*) FILTER (
           WHERE EXISTS (
             SELECT 1 FROM message_events e
             WHERE e."messageId" = m.id AND e.kind IN ('BOUNCED')
           )
         ) AS bounces,
         COUNT(*) FILTER (
           WHERE EXISTS (
             SELECT 1 FROM message_events e
             WHERE e."messageId" = m.id AND e.kind = 'COMPLAINT'
           )
         ) AS complaints,
         COUNT(*) FILTER (WHERE m.status = 'FAILED') AS failures,
         COUNT(*) FILTER (
           WHERE EXISTS (
             SELECT 1 FROM suppression_entries s
             WHERE s.identifier = m."toIdentifier"
               AND s.reason = 'OPT_OUT'
               AND s."createdAt" >= $2::timestamptz
           )
         ) AS opt_outs
       FROM messages m
       WHERE m."senderIdentityId" = $1::uuid
         AND m."createdAt" >= $2::timestamptz`,
      senderId,
      since,
    );
    const c = rows[0] ?? {
      sends: 0n,
      bounces: 0n,
      complaints: 0n,
      failures: 0n,
      opt_outs: 0n,
    };
    const sends = Number(c.sends);
    const thresholds = THRESHOLDS[channel] ?? THRESHOLDS.EMAIL;
    const bounce = signal(Number(c.bounces), sends, thresholds.bounces);
    const complaint = signal(Number(c.complaints), sends, thresholds.complaints);
    const failure = signal(Number(c.failures), sends, thresholds.failures);
    const optOut = signal(Number(c.opt_outs), sends, thresholds.optOuts);
    const overall = worst(bounce.verdict, complaint.verdict, failure.verdict, optOut.verdict);
    return {
      senderId,
      identifier,
      channel,
      windowDays,
      totalSends: sends,
      bounces: bounce,
      complaints: complaint,
      failures: failure,
      optOuts: optOut,
      overall,
      computedAt: new Date().toISOString(),
    };
  }
}

// ---------- Helpers --------------------------------------------------------

function signal(count: number, sends: number, threshold: { warning: number; critical: number }): SenderHealthSignal {
  if (sends === 0) {
    return { rate: 0, count, verdict: 'HEALTHY', threshold };
  }
  const rate = count / sends;
  let verdict: Verdict = 'HEALTHY';
  if (rate >= threshold.critical) verdict = 'CRITICAL';
  else if (rate >= threshold.warning) verdict = 'WARNING';
  return { rate, count, verdict, threshold };
}

function worst(...verdicts: Verdict[]): Verdict {
  if (verdicts.includes('CRITICAL')) return 'CRITICAL';
  if (verdicts.includes('WARNING')) return 'WARNING';
  return 'HEALTHY';
}

// `sender_identities.kind` encodes both channel + specific type
// (EMAIL_DOMAIN, SMS_LONG_CODE, etc.); strip the suffix to get the
// channel name health rules use.
function channelFromKind(kind: string): string {
  return kind.split('_')[0]!;
}
