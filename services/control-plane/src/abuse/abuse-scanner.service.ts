// Outbound content abuse scanner.
//
// Runs on every outbound message body before the dispatcher hands it
// to a provider. Two reasons:
//
//   • Reputation. Carriers + receiving MTAs share spam-trap data; if
//     our IPs become known scam-emitters, every customer's deliverability
//     suffers. Detecting + blocking obvious scam patterns up front
//     keeps the platform's neighborhood reputation clean.
//
//   • Liability. A few jurisdictions hold the provider responsible
//     for clearly-illegal content (e.g., the FCC's recent SMS rules).
//     "We didn't know" stops being a defense once one of our customers
//     blasts a phishing kit through us.
//
// Three rule classes:
//
//   • REGEX     — fast-path patterns for known scam markers (lottery
//                 wins, crypto airdrops, tax-refund spoofs, etc).
//   • PII_LEAK  — outbound that contains what looks like raw card numbers
//                 or SSNs. Block in BLOCK mode; otherwise warn the operator.
//   • LLM       — borderline cases routed to the AI plane for
//                 classification. Cheap; only fires when the regex
//                 layer found nothing definitive.
//
// Verdicts: ALLOW / FLAG (let it through but record an event) / BLOCK
// (refuse the send). Operators can downgrade BLOCK → FLAG per-rule via
// tenant.metadataJson.compliance.abuseOverrides; the dashboard surfaces
// every override on the audit page.

import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type AbuseVerdict = 'ALLOW' | 'FLAG' | 'BLOCK';

export interface AbuseRuleHit {
  ruleId: string;
  ruleClass: 'REGEX' | 'PII_LEAK' | 'LLM';
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  excerpt: string;            // ≤ 80 chars — never the whole body in the audit log
  reason: string;
}

export interface AbuseDecision {
  verdict: AbuseVerdict;
  hits: AbuseRuleHit[];
  durationMs: number;
}

interface RegexRule {
  id: string;
  pattern: RegExp;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  reason: string;
  defaultVerdict: AbuseVerdict;
}

const REGEX_RULES: RegexRule[] = [
  {
    id: 'lottery-win',
    pattern: /\b(you('| ha)ve won|congratulations.*winner|claim.*prize)\b/i,
    severity: 'HIGH',
    reason: 'Common lottery / sweepstakes scam phrasing.',
    defaultVerdict: 'BLOCK',
  },
  {
    id: 'crypto-airdrop',
    pattern: /\b(airdrop|free crypto|claim.*tokens?|wallet.*verif)\b/i,
    severity: 'HIGH',
    reason: 'Crypto-airdrop scam markers.',
    defaultVerdict: 'BLOCK',
  },
  {
    id: 'tax-refund-spoof',
    pattern: /\b(IRS|HMRC|GST.*council).*(refund|owed|claim)/i,
    severity: 'HIGH',
    reason: 'Tax-authority impersonation.',
    defaultVerdict: 'BLOCK',
  },
  {
    id: 'package-redelivery',
    pattern: /\b(usps|ups|fedex|royal mail|india post).*reschedul/i,
    severity: 'MEDIUM',
    reason: 'Package-redelivery phish kit. Common but legitimate uses exist.',
    defaultVerdict: 'FLAG',
  },
  {
    id: 'urgent-credentials',
    pattern: /\b(verify.*account|reset.*password|expir).*click\s+here\b/i,
    severity: 'MEDIUM',
    reason: 'Credential-phish CTA.',
    defaultVerdict: 'FLAG',
  },
  {
    id: 'lookalike-domain',
    pattern: /https?:\/\/[a-z0-9-]*\.(?:tk|ml|ga|cf|gq|top|click|country|kim|loan|stream)\b/i,
    severity: 'MEDIUM',
    reason: 'Link to high-abuse TLD.',
    defaultVerdict: 'FLAG',
  },
  {
    id: 'pii-card-number',
    pattern: /\b(?:\d[ -]?){13,16}\b/,
    severity: 'HIGH',
    reason: 'Possible PAN (card number) in body.',
    defaultVerdict: 'BLOCK',
  },
  {
    id: 'pii-ssn',
    pattern: /\b\d{3}-\d{2}-\d{4}\b/,
    severity: 'HIGH',
    reason: 'Possible US SSN in body.',
    defaultVerdict: 'BLOCK',
  },
];

const LLM_TRIGGER_THRESHOLD = 'MEDIUM';     // run LLM if highest hit ≥ this severity

@Injectable()
export class AbuseScannerService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Hot path ---------------------------------------------------

  async scan(input: {
    tenantId: string;
    projectId: string;
    channel: string;
    senderIdentifier?: string;
    body: string;
    subject?: string;
    callLLM?: boolean;
  }): Promise<AbuseDecision> {
    const start = Date.now();
    const haystack = [input.subject ?? '', input.body].join(' ');
    const hits: AbuseRuleHit[] = [];

    for (const rule of REGEX_RULES) {
      const m = rule.pattern.exec(haystack);
      if (!m) continue;
      hits.push({
        ruleId: rule.id,
        ruleClass: rule.id.startsWith('pii-') ? 'PII_LEAK' : 'REGEX',
        severity: rule.severity,
        excerpt: m[0].slice(0, 80),
        reason: rule.reason,
      });
    }

    let verdict = combineVerdict(hits, await this.tenantOverrides(input.tenantId));

    if (
      input.callLLM !== false &&
      verdict !== 'BLOCK' &&
      hits.some((h) => severityRank(h.severity) >= severityRank(LLM_TRIGGER_THRESHOLD))
    ) {
      const llmHit = await this.classifyWithLlm(input);
      if (llmHit) {
        hits.push(llmHit);
        verdict = combineVerdict(hits, await this.tenantOverrides(input.tenantId));
      }
    }

    // Persist a row in the audit log when we either FLAG or BLOCK so
    // operators can review false positives. ALLOW with no hits is not
    // worth the row.
    if (hits.length > 0) {
      await this.recordHit(input.tenantId, input.projectId, input.channel, verdict, hits).catch(() => {
        // Never block a send because audit insert failed.
      });
    }

    return { verdict, hits, durationMs: Date.now() - start };
  }

  // ---------- LLM bridge -------------------------------------------------

  private async classifyWithLlm(input: {
    tenantId: string;
    channel: string;
    body: string;
    subject?: string;
  }): Promise<AbuseRuleHit | null> {
    try {
      const url = `${process.env.AI_PLANE_URL ?? 'http://ai-agents:8080'}/abuse/classify`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tenantId: input.tenantId,
          channel: input.channel,
          subject: input.subject ?? null,
          body: input.body.slice(0, 4096),
        }),
        signal: AbortSignal.timeout(800),    // hot path; bail fast
      });
      if (!res.ok) return null;
      const out = (await res.json()) as { abusive: boolean; severity?: 'LOW' | 'MEDIUM' | 'HIGH'; reason?: string; excerpt?: string };
      if (!out.abusive) return null;
      return {
        ruleId: 'llm-classifier',
        ruleClass: 'LLM',
        severity: out.severity ?? 'MEDIUM',
        excerpt: (out.excerpt ?? '').slice(0, 80),
        reason: out.reason ?? 'LLM flagged content as likely abusive',
      };
    } catch {
      return null;
    }
  }

  // ---------- Tenant overrides ------------------------------------------

  private async tenantOverrides(tenantId: string): Promise<Record<string, AbuseVerdict>> {
    const rows = await this.prisma.$queryRawUnsafe<{ metadata_json: unknown }[]>(
      `SELECT metadata_json FROM tenants WHERE id = $1::uuid LIMIT 1`,
      tenantId,
    );
    if (!rows[0]) return {};
    const meta = (rows[0].metadata_json ?? {}) as Record<string, unknown>;
    const compliance = (meta.compliance ?? {}) as Record<string, unknown>;
    return ((compliance.abuseOverrides ?? {}) as Record<string, AbuseVerdict>) ?? {};
  }

  // ---------- Audit -----------------------------------------------------

  private async recordHit(
    tenantId: string,
    projectId: string,
    channel: string,
    verdict: AbuseVerdict,
    hits: AbuseRuleHit[],
  ): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO audit_events
         (tenant_id, actor_kind, actor_id, action, resource_type, resource_id,
          outcome, metadata_json, prev_hash, row_hash, occurred_at)
       VALUES ($1,'SYSTEM',NULL,$2,'Message',NULL,'SUCCESS',$3::jsonb,NULL,$4,now())`,
      tenantId,
      verdict === 'BLOCK' ? 'abuse.blocked' : 'abuse.flagged',
      JSON.stringify({
        projectId,
        channel,
        verdict,
        hits: hits.map((h) => ({
          ruleId: h.ruleId,
          ruleClass: h.ruleClass,
          severity: h.severity,
          // We deliberately persist the excerpt, not the body, so the
          // audit row doesn't accumulate a copy of every flagged body.
          excerpt: h.excerpt,
        })),
      }),
      createHash('sha256').update(`abuse:${tenantId}:${verdict}:${Date.now()}`).digest('hex'),
    );
  }
}

// ---------- Helpers --------------------------------------------------------

function severityRank(s: 'LOW' | 'MEDIUM' | 'HIGH'): number {
  return s === 'HIGH' ? 3 : s === 'MEDIUM' ? 2 : 1;
}

function combineVerdict(hits: AbuseRuleHit[], overrides: Record<string, AbuseVerdict>): AbuseVerdict {
  if (hits.length === 0) return 'ALLOW';
  let worst: AbuseVerdict = 'ALLOW';
  for (const h of hits) {
    const overridden = overrides[h.ruleId];
    const def = REGEX_RULES.find((r) => r.id === h.ruleId)?.defaultVerdict ?? (h.severity === 'HIGH' ? 'BLOCK' : 'FLAG');
    const v: AbuseVerdict = overridden ?? def;
    if (v === 'BLOCK') return 'BLOCK';
    if (v === 'FLAG') worst = 'FLAG';
  }
  return worst;
}
