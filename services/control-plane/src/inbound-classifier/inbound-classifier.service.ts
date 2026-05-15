// Inbound message spam / abuse classifier.
//
// The outbound abuse scanner already exists; this is the mirror image
// for inbound. Reasons we want it:
//
//   • Cold spam from acquired phone numbers (US 10DLC numbers
//     frequently get hammered with bulk SMS spam from previous owners)
//   • Bot replies hitting our chat widget at high volume
//   • Phishing attempts from legitimate-looking domains pretending to
//     reply to one of our outbound emails
//
// The inbound dispatcher calls `classify()` before queueing the
// message to a conversation. SPAM verdicts route straight to a hidden
// "spam" sub-inbox so operators can audit them without polluting the
// main view.
//
// We layer three signals:
//
//   1. Reputation of the sender (E.164 / email / handle) — repeat
//      offenders flagged faster.
//   2. Content heuristics — same regex set as the outbound scanner but
//      tuned for inbound (e.g., "wrong number" recovery).
//   3. Sender-frequency rate-limit per minute / hour to catch bot
//      bursts even when the content looks clean.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type Verdict = 'INBOX' | 'SUSPICIOUS' | 'SPAM' | 'ABUSE';

export interface ClassificationInput {
  tenantId: string;
  projectId: string;
  channel: 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';
  fromIdentifier: string;
  toIdentifier: string;
  subject?: string;
  body?: string;
}

export interface ClassificationResult {
  verdict: Verdict;
  score: number;             // 0..1, higher = more likely spam
  reasons: string[];
  // The dispatcher honors `routeToSpamInbox` to bypass conversation
  // creation entirely.
  routeToSpamInbox: boolean;
  durationMs: number;
}

interface ContentRule {
  id: string;
  pattern: RegExp;
  weight: number;            // contribution to the score in [0..1]
  reason: string;
}

const CONTENT_RULES: ContentRule[] = [
  {
    id: 'crypto-pump',
    pattern: /\b(pump|moon|x100|presale|airdrop)\b/i,
    weight: 0.45,
    reason: 'Crypto pump-and-dump phrasing',
  },
  {
    id: 'click-bait-link',
    pattern: /\b(?:click|tap|visit)\s+(?:here|now|this)\b.*https?:\/\//i,
    weight: 0.4,
    reason: 'Click-bait CTA with link',
  },
  {
    id: 'obfuscated-link',
    pattern: /\b(?:bit\.ly|tinyurl\.com|t\.co|tr\.im|goo\.gl|ow\.ly)\//i,
    weight: 0.3,
    reason: 'Obfuscated short-link',
  },
  {
    id: 'fake-verification',
    pattern: /\b(verify|confirm|secure)\s+(?:your\s+)?(account|password|wallet|identity)\b/i,
    weight: 0.5,
    reason: 'Phishing-style verification request',
  },
  {
    id: 'wrong-number',
    pattern: /\b(wrong\s+number|stop\s+texting|leave\s+me\s+alone|do\s+not\s+contact)\b/i,
    weight: 0.0, // not spam, but we surface it
    reason: 'Recipient indicates wrong number — automatic suppression candidate',
  },
  {
    id: 'abusive-language',
    pattern: /\b(fuck\s+you|kill\s+yourself|kys|die\s+already)\b/i,
    weight: 1.0,
    reason: 'Abusive content — flagged for human review',
  },
  {
    id: 'promo-spam',
    pattern: /\b(act\s+now|limited\s+time|free\s+gift|click\s+below)\b.*(?:[!]{2,}|\bnow\b)/i,
    weight: 0.35,
    reason: 'Generic promo spam tropes',
  },
  {
    id: 'lottery-claim',
    pattern: /\b(you('| ha)ve won|congratulations.*winner|claim.*prize)\b/i,
    weight: 0.6,
    reason: 'Lottery / sweepstakes claim',
  },
];

const FREQ_WINDOW_MS = 60 * 1000;     // 60s burst window
const FREQ_THRESHOLD = 8;             // > 8 inbound from one sender per minute = bot

@Injectable()
export class InboundClassifierService {
  constructor(private readonly prisma: PrismaService) {}

  async classify(input: ClassificationInput): Promise<ClassificationResult> {
    const start = Date.now();
    const reasons: string[] = [];
    let score = 0;
    let abusive = false;
    let wrongNumber = false;

    // --- Content heuristics --------------------------------------------

    const haystack = `${input.subject ?? ''}\n${input.body ?? ''}`;
    for (const rule of CONTENT_RULES) {
      if (rule.pattern.test(haystack)) {
        score = Math.min(1, score + rule.weight);
        reasons.push(`${rule.id}: ${rule.reason}`);
        if (rule.id === 'abusive-language') abusive = true;
        if (rule.id === 'wrong-number') wrongNumber = true;
      }
    }

    // --- Frequency check -----------------------------------------------

    const recentCount = await this.recentInboundCount(input);
    if (recentCount >= FREQ_THRESHOLD) {
      score = Math.min(1, score + 0.4);
      reasons.push(
        `frequency: ${recentCount} inbound from this sender in the last 60s — likely bot`,
      );
    }

    // --- Sender reputation ---------------------------------------------

    const reputation = await this.senderReputation(input);
    if (reputation.priorSpamCount > 3) {
      score = Math.min(1, score + 0.5);
      reasons.push(
        `reputation: sender has ${reputation.priorSpamCount} prior spam classifications`,
      );
    }
    if (reputation.priorComplaintCount > 0) {
      score = Math.min(1, score + 0.3);
      reasons.push(
        `reputation: ${reputation.priorComplaintCount} prior complaint(s) on this sender`,
      );
    }

    // --- Verdict --------------------------------------------------------

    let verdict: Verdict;
    if (abusive) verdict = 'ABUSE';
    else if (score >= 0.85) verdict = 'SPAM';
    else if (score >= 0.45) verdict = 'SUSPICIOUS';
    else verdict = 'INBOX';

    // Wrong-number replies aren't spam in the strict sense, but the
    // operator should still see them as "actionable" so they show up
    // in the main inbox alongside a "suppress?" prompt.
    if (wrongNumber && verdict === 'INBOX') {
      reasons.push('actionable: candidate for automatic suppression');
    }

    return {
      verdict,
      score,
      reasons,
      routeToSpamInbox: verdict === 'SPAM' || verdict === 'ABUSE',
      durationMs: Date.now() - start,
    };
  }

  // ---------- Internals -------------------------------------------------

  private async recentInboundCount(input: ClassificationInput): Promise<number> {
    type Row = { count: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT COUNT(*)::bigint AS count
       FROM messages
       WHERE "tenantId" = $1::uuid AND "projectId" = $2::uuid
         AND direction = 'INBOUND'
         AND "fromIdentifier" = $3
         AND "createdAt" > now() - ($4 || ' milliseconds')::interval`,
      input.tenantId,
      input.projectId,
      input.fromIdentifier,
      FREQ_WINDOW_MS,
    );
    return Number(rows[0]?.count ?? 0);
  }

  private async senderReputation(input: ClassificationInput): Promise<{
    priorSpamCount: number;
    priorComplaintCount: number;
  }> {
    type SpamRow = { count: bigint };
    type ComplaintRow = { count: bigint };
    const [spamRows, complaintRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<SpamRow[]>(
        `SELECT COUNT(*)::bigint AS count FROM audit_events
         WHERE "tenantId" = $1::uuid AND action = 'inbound.classified_spam'
           AND ("metadataJson" ->> 'fromIdentifier') = $2
           AND "createdAt" > now() - interval '30 days'`,
        input.tenantId,
        input.fromIdentifier,
      ).catch(() => [{ count: 0n }] as SpamRow[]),
      this.prisma.$queryRawUnsafe<ComplaintRow[]>(
        `SELECT COUNT(*)::bigint AS count FROM suppression_entries
         WHERE "tenantId" = $1::uuid AND identifier = $2 AND reason = 'COMPLAINT'`,
        input.tenantId,
        input.fromIdentifier,
      ).catch(() => [{ count: 0n }] as ComplaintRow[]),
    ]);
    return {
      priorSpamCount: Number(spamRows[0]?.count ?? 0),
      priorComplaintCount: Number(complaintRows[0]?.count ?? 0),
    };
  }
}
