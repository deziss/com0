// DLP (Data Loss Prevention) scanner for outbound content.
//
// Catches "we accidentally sent a credit card / SSN / AWS key" before
// the message leaves the platform. Three actions: ALLOW (audit only),
// REDACT (replace match with ***), BLOCK (drop the send into DLQ).
//
// We ship a builtin catalog of high-signal patterns and let tenants
// add their own. Builtin rules are tenant_id=NULL with scope=BUILTIN
// and seeded by the migration (or auto-seeded on first scan if the
// table is empty).
//
// Performance: rule set cached in-memory with a 60-second TTL, since
// every outbound send hits this code path. The regex compilation is
// done once at cache load.

import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type DlpScope = 'BUILTIN' | 'TENANT';
export type DlpAction = 'ALLOW' | 'REDACT' | 'BLOCK';
export type DlpKind =
  | 'PAN'
  | 'SSN'
  | 'AWS_KEY'
  | 'JWT_SECRET'
  | 'API_KEY'
  | 'EMAIL'
  | 'PHONE'
  | 'PASSPORT'
  | 'NHS'
  | 'SIN'
  | 'CUSTOM';

export interface DlpRule {
  id: string;
  tenantId: string | null;
  scope: DlpScope;
  name: string;
  pattern: string;
  kind: DlpKind;
  action: DlpAction;
  channels: string[];
  trustedRecipients: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ScanResult {
  action: DlpAction;
  scanned: number;            // bytes
  hits: { ruleId: string | null; kind: DlpKind; matches: number; ruleName: string }[];
  redactedBody: string | null;
}

const CACHE_TTL_MS = 60_000;

const BUILTIN_SEED: Omit<DlpRule, 'id' | 'createdAt' | 'updatedAt'>[] = [
  {
    tenantId: null,
    scope: 'BUILTIN',
    name: 'credit_card_PAN',
    // Luhn-style 13–19 digit PAN with optional grouping. Real Luhn check
    // is done in code below; this regex is the candidate filter.
    pattern: '\\b(?:\\d[ -]*?){13,19}\\b',
    kind: 'PAN',
    action: 'REDACT',
    channels: ['*'],
    trustedRecipients: [],
    enabled: true,
  },
  {
    tenantId: null,
    scope: 'BUILTIN',
    name: 'us_ssn',
    pattern: '\\b\\d{3}-\\d{2}-\\d{4}\\b',
    kind: 'SSN',
    action: 'BLOCK',
    channels: ['*'],
    trustedRecipients: [],
    enabled: true,
  },
  {
    tenantId: null,
    scope: 'BUILTIN',
    name: 'aws_access_key',
    pattern: '\\bAKIA[0-9A-Z]{16}\\b',
    kind: 'AWS_KEY',
    action: 'BLOCK',
    channels: ['*'],
    trustedRecipients: [],
    enabled: true,
  },
  {
    tenantId: null,
    scope: 'BUILTIN',
    name: 'jwt_secret_like',
    pattern: '\\beyJ[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b',
    kind: 'JWT_SECRET',
    action: 'BLOCK',
    channels: ['*'],
    trustedRecipients: [],
    enabled: true,
  },
];

interface CompiledRule {
  raw: DlpRule;
  regex: RegExp;
}

@Injectable()
export class DlpScannerService {
  private cache: { rules: CompiledRule[]; expiresAt: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Scan hot path ----------------------------------------------

  async scan(input: {
    tenantId: string;
    messageId?: string;
    channel: string;
    recipient?: string;
    body: string;
  }): Promise<ScanResult> {
    const rules = await this.activeRulesFor(input.tenantId);
    const matchedRules: { rule: DlpRule; matches: RegExpMatchArray[] }[] = [];

    for (const r of rules) {
      if (!matchesChannel(r.raw, input.channel)) continue;
      if (recipientTrusted(r.raw, input.recipient)) continue;
      const matches: RegExpMatchArray[] = [];
      let m: RegExpMatchArray | null;
      r.regex.lastIndex = 0;
      while ((m = r.regex.exec(input.body)) !== null) {
        if (r.raw.kind === 'PAN' && !luhnValid(stripNonDigits(m[0]))) {
          continue;          // candidate wasn't a real card
        }
        matches.push(m);
        if (!r.regex.global) break;
      }
      if (matches.length > 0) matchedRules.push({ rule: r.raw, matches });
    }

    // Resolve action: BLOCK wins over REDACT wins over ALLOW.
    let finalAction: DlpAction = 'ALLOW';
    for (const { rule } of matchedRules) {
      if (rule.action === 'BLOCK') finalAction = 'BLOCK';
      else if (rule.action === 'REDACT' && finalAction !== 'BLOCK') finalAction = 'REDACT';
    }

    // Apply redaction if needed.
    let redacted: string | null = null;
    if (finalAction === 'REDACT') {
      let body = input.body;
      for (const { rule } of matchedRules) {
        if (rule.action !== 'REDACT') continue;
        const re = new RegExp(rule.pattern, 'gi');
        body = body.replace(re, '***');
      }
      redacted = body;
    }

    // Log hits.
    const hits = matchedRules.map(({ rule, matches }) => ({
      ruleId: rule.id,
      kind: rule.kind,
      matches: matches.length,
      ruleName: rule.name,
    }));
    for (const { rule, matches } of matchedRules) {
      const digest = matches[0]?.[0]
        ? crypto.createHash('sha256').update(matches[0][0]).digest('hex').slice(0, 16)
        : null;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO dlp_hits
           (tenant_id, message_id, rule_id, kind, action_taken, channel, match_count, match_digest)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8)`,
        input.tenantId,
        input.messageId ?? null,
        rule.id,
        rule.kind,
        finalAction,
        input.channel,
        matches.length,
        digest,
      );
    }

    return {
      action: finalAction,
      scanned: input.body.length,
      hits,
      redactedBody: redacted,
    };
  }

  // ---------- Rule CRUD ---------------------------------------------------

  async createRule(input: {
    tenantId: string;
    name: string;
    pattern: string;
    kind: DlpKind;
    action: DlpAction;
    channels?: string[];
    trustedRecipients?: string[];
    createdBy: string;
  }): Promise<DlpRule> {
    try {
      new RegExp(input.pattern, 'gi');
    } catch (err) {
      throw new BadRequestException(`invalid regex: ${(err as Error).message}`);
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO dlp_rules
         (id, tenant_id, scope, name, pattern, kind, action, channels, trusted_recipients, created_by)
       VALUES ($1::uuid, $2::uuid, 'TENANT', $3, $4, $5, $6,
               COALESCE($7::text[], ARRAY['*']),
               COALESCE($8::text[], ARRAY[]::TEXT[]),
               $9::uuid)`,
      id,
      input.tenantId,
      input.name,
      input.pattern,
      input.kind,
      input.action,
      input.channels,
      input.trustedRecipients,
      input.createdBy,
    );
    this.invalidateCache();
    const [row] = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM dlp_rules WHERE id = $1::uuid`,
      id,
    );
    return toRule(row);
  }

  async setEnabled(input: { tenantId: string; ruleId: string; enabled: boolean }): Promise<void> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE dlp_rules SET enabled = $3, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.ruleId,
      input.tenantId,
      input.enabled,
    );
    if (result === 0) throw new NotFoundException('rule not found');
    this.invalidateCache();
  }

  async list(tenantId: string): Promise<DlpRule[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM dlp_rules
       WHERE tenant_id = $1::uuid OR scope = 'BUILTIN'
       ORDER BY scope DESC, name ASC`,
      tenantId,
    );
    return rows.map(toRule);
  }

  // Hits surface for the compliance dashboard.
  async recentHits(input: {
    tenantId: string;
    limit?: number;
  }): Promise<{
    id: string;
    ruleId: string | null;
    kind: DlpKind;
    actionTaken: DlpAction;
    channel: string;
    matchCount: number;
    matchDigest: string | null;
    detectedAt: string;
  }[]> {
    const limit = Math.min(input.limit ?? 200, 1000);
    type Row = {
      id: string;
      rule_id: string | null;
      kind: DlpKind;
      action_taken: DlpAction;
      channel: string;
      match_count: number;
      match_digest: string | null;
      detected_at: Date;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, rule_id, kind, action_taken, channel, match_count, match_digest, detected_at
       FROM dlp_hits
       WHERE tenant_id = $1::uuid
       ORDER BY detected_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      ruleId: r.rule_id,
      kind: r.kind,
      actionTaken: r.action_taken,
      channel: r.channel,
      matchCount: r.match_count,
      matchDigest: r.match_digest,
      detectedAt: r.detected_at.toISOString(),
    }));
  }

  // ---------- Internals ---------------------------------------------------

  private async activeRulesFor(tenantId: string): Promise<CompiledRule[]> {
    const now = Date.now();
    if (this.cache && this.cache.expiresAt > now) return this.cache.rules;

    // Lazy-seed the builtin catalog on first scan.
    const rows = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM dlp_rules
       WHERE enabled = TRUE
         AND (scope = 'BUILTIN' OR tenant_id = $1::uuid)`,
      tenantId,
    );
    if (rows.filter((r) => r.scope === 'BUILTIN').length === 0) {
      for (const seed of BUILTIN_SEED) {
        await this.prisma
          .$executeRawUnsafe(
            `INSERT INTO dlp_rules
               (tenant_id, scope, name, pattern, kind, action, channels, trusted_recipients)
             VALUES (NULL, 'BUILTIN', $1, $2, $3, $4, $5::text[], $6::text[])
             ON CONFLICT (tenant_id, scope, name) DO NOTHING`,
            seed.name,
            seed.pattern,
            seed.kind,
            seed.action,
            seed.channels,
            seed.trustedRecipients,
          )
          .catch(() => undefined);
      }
      // Re-read with the seeds.
      const reseeded = await this.prisma.$queryRawUnsafe<RawRule[]>(
        `SELECT * FROM dlp_rules
         WHERE enabled = TRUE
           AND (scope = 'BUILTIN' OR tenant_id = $1::uuid)`,
        tenantId,
      );
      const compiled = reseeded.map((r) => compileRule(toRule(r)));
      this.cache = { rules: compiled, expiresAt: now + CACHE_TTL_MS };
      return compiled;
    }

    const compiled = rows.map((r) => compileRule(toRule(r)));
    this.cache = { rules: compiled, expiresAt: now + CACHE_TTL_MS };
    return compiled;
  }

  private invalidateCache(): void {
    this.cache = null;
  }
}

// ---------- Pure helpers ---------------------------------------------------

function matchesChannel(r: DlpRule, channel: string): boolean {
  return r.channels.includes('*') || r.channels.includes(channel);
}

function recipientTrusted(r: DlpRule, recipient: string | undefined): boolean {
  if (!recipient || r.trustedRecipients.length === 0) return false;
  return r.trustedRecipients.some((p) => recipient.includes(p));
}

function compileRule(r: DlpRule): CompiledRule {
  return { raw: r, regex: new RegExp(r.pattern, 'gi') };
}

function stripNonDigits(s: string): string {
  return s.replace(/\D+/g, '');
}

function luhnValid(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

interface RawRule {
  id: string;
  tenant_id: string | null;
  scope: DlpScope;
  name: string;
  pattern: string;
  kind: DlpKind;
  action: DlpAction;
  channels: string[];
  trusted_recipients: string[];
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

function toRule(r: RawRule): DlpRule {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    scope: r.scope,
    name: r.name,
    pattern: r.pattern,
    kind: r.kind,
    action: r.action,
    channels: r.channels,
    trustedRecipients: r.trusted_recipients,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
