// Brand safety / content moderation for outbound content.
//
// DLP (`dlp-scanner`) catches secret leakage; brand safety catches
// reputation-damaging content. Categories include profanity, regulated
// products (gambling, alcohol, firearms, crypto), medical claims,
// political/election content, and competitor mentions.
//
// Policy resolution per (tenant, category):
//   • If the tenant's policy explicitly maps the category → that action.
//   • Otherwise → the policy's default_action.
//   • Built-in rules apply unless the tenant's policy ALLOWs the
//     category outright.
//
// `evaluate(text)` returns the final ALLOW/WARN/BLOCK plus the list of
// matched rules. The send pipeline calls this before dispatch; WARN
// is surfaced to the operator (queued for review) instead of dropping
// the send.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type SafetyAction = 'ALLOW' | 'WARN' | 'BLOCK';
export type RuleScope = 'BUILTIN' | 'TENANT';
export type RuleMatcher = 'KEYWORD' | 'REGEX';

export interface SafetyPolicy {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  defaultAction: SafetyAction;
  categoryActions: Record<string, SafetyAction>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SafetyRule {
  id: string;
  tenantId: string | null;
  scope: RuleScope;
  category: string;
  matcher: RuleMatcher;
  pattern: string;
  language: string;
  severity: number;
  enabled: boolean;
  createdAt: string;
}

export interface EvaluationResult {
  decision: SafetyAction;
  matched: { ruleId: string; category: string; matched: string; severity: number }[];
}

const CACHE_TTL_MS = 60_000;

interface CachedRules {
  builtin: SafetyRule[];
  tenant: SafetyRule[];
  expiresAt: number;
}

@Injectable()
export class BrandSafetyService {
  private readonly ruleCache = new Map<string, CachedRules>();

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Policy CRUD -------------------------------------------------

  async createPolicy(input: {
    tenantId: string;
    name: string;
    description?: string;
    defaultAction?: SafetyAction;
    categoryActions?: Record<string, SafetyAction>;
    createdBy: string;
  }): Promise<SafetyPolicy> {
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO brand_safety_policies
         (id, tenant_id, name, description, default_action, category_actions, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4,
               COALESCE($5, 'ALLOW'),
               COALESCE($6::jsonb, '{}'::jsonb),
               $7::uuid)`,
      id,
      input.tenantId,
      input.name,
      input.description ?? null,
      input.defaultAction,
      input.categoryActions ? JSON.stringify(input.categoryActions) : null,
      input.createdBy,
    );
    return (await this.getPolicy({ tenantId: input.tenantId, id }))!;
  }

  async updateCategoryActions(input: {
    tenantId: string;
    policyId: string;
    categoryActions: Record<string, SafetyAction>;
  }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE brand_safety_policies
       SET category_actions = $3::jsonb, updated_at = now()
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.policyId,
      input.tenantId,
      JSON.stringify(input.categoryActions),
    );
  }

  async listPolicies(tenantId: string): Promise<SafetyPolicy[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawPolicy[]>(
      `SELECT * FROM brand_safety_policies WHERE tenant_id = $1::uuid ORDER BY created_at DESC`,
      tenantId,
    );
    return rows.map(toPolicy);
  }

  async getPolicy(input: { tenantId: string; id: string }): Promise<SafetyPolicy | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawPolicy[]>(
      `SELECT * FROM brand_safety_policies WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id,
      input.tenantId,
    );
    return row ? toPolicy(row) : null;
  }

  // ---------- Rule CRUD ---------------------------------------------------

  async addRule(input: {
    tenantId: string;
    category: string;
    matcher: RuleMatcher;
    pattern: string;
    language?: string;
    severity?: number;
  }): Promise<SafetyRule> {
    if (input.matcher === 'REGEX') {
      try {
        new RegExp(input.pattern, 'i');
      } catch (err) {
        throw new BadRequestException(`invalid regex: ${(err as Error).message}`);
      }
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO brand_safety_rules
         (id, tenant_id, scope, category, matcher, pattern, language, severity)
       VALUES ($1::uuid, $2::uuid, 'TENANT', $3, $4, $5, COALESCE($6, '*'), COALESCE($7, 3))`,
      id,
      input.tenantId,
      input.category,
      input.matcher,
      input.pattern,
      input.language,
      input.severity,
    );
    this.invalidateCache(input.tenantId);
    return (await this.getRule(id))!;
  }

  async deleteRule(input: { tenantId: string; ruleId: string }): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM brand_safety_rules WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.ruleId,
      input.tenantId,
    );
    this.invalidateCache(input.tenantId);
  }

  async listRules(tenantId: string): Promise<SafetyRule[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM brand_safety_rules
       WHERE tenant_id = $1::uuid OR scope = 'BUILTIN'
       ORDER BY scope DESC, category, severity DESC`,
      tenantId,
    );
    return rows.map(toRule);
  }

  async getRule(ruleId: string): Promise<SafetyRule | null> {
    const [row] = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM brand_safety_rules WHERE id = $1::uuid`,
      ruleId,
    );
    return row ? toRule(row) : null;
  }

  // ---------- Evaluation hot path ----------------------------------------

  async evaluate(input: {
    tenantId: string;
    text: string;
    language?: string;
    policyId?: string;
    messageId?: string;
    templateId?: string;
  }): Promise<EvaluationResult> {
    const policy = input.policyId
      ? await this.getPolicy({ tenantId: input.tenantId, id: input.policyId })
      : await this.defaultPolicyFor(input.tenantId);
    const { builtin, tenant } = await this.activeRulesFor(input.tenantId);
    const lang = input.language ?? '*';

    const matched: EvaluationResult['matched'] = [];
    const allRules = [...builtin, ...tenant];
    for (const rule of allRules) {
      if (rule.language !== '*' && rule.language !== lang && lang !== '*') continue;
      // BUILTIN rules are skipped when the tenant's policy ALLOWs the category.
      if (rule.scope === 'BUILTIN' && policy?.categoryActions[rule.category] === 'ALLOW') continue;
      const hit = ruleMatches(rule, input.text);
      if (hit) matched.push({ ruleId: rule.id, category: rule.category, matched: hit, severity: rule.severity });
    }

    // Resolve to the final action: BLOCK > WARN > ALLOW.
    let decision: SafetyAction = 'ALLOW';
    for (const m of matched) {
      const action = policy?.categoryActions[m.category] ?? policy?.defaultAction ?? 'WARN';
      if (action === 'BLOCK') {
        decision = 'BLOCK';
        break;
      }
      if (action === 'WARN' && decision === 'ALLOW') decision = 'WARN';
    }

    await this.prisma.$executeRawUnsafe(
      `INSERT INTO brand_safety_decisions
         (tenant_id, policy_id, message_id, template_id, decision, matched_rules)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6::jsonb)`,
      input.tenantId,
      policy?.id ?? null,
      input.messageId ?? null,
      input.templateId ?? null,
      decision,
      JSON.stringify(matched),
    );

    return { decision, matched };
  }

  async recentDecisions(input: {
    tenantId: string;
    limit?: number;
  }): Promise<{
    id: string;
    decision: SafetyAction;
    matchedCount: number;
    decidedAt: string;
  }[]> {
    const limit = Math.min(input.limit ?? 100, 500);
    type Row = { id: string; decision: SafetyAction; matched_rules: unknown[]; decided_at: Date };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, decision, matched_rules, decided_at
       FROM brand_safety_decisions
       WHERE tenant_id = $1::uuid
       ORDER BY decided_at DESC
       LIMIT $2`,
      input.tenantId,
      limit,
    );
    return rows.map((r) => ({
      id: r.id,
      decision: r.decision,
      matchedCount: Array.isArray(r.matched_rules) ? r.matched_rules.length : 0,
      decidedAt: r.decided_at.toISOString(),
    }));
  }

  // ---------- Internals --------------------------------------------------

  private async defaultPolicyFor(tenantId: string): Promise<SafetyPolicy | null> {
    const policies = await this.listPolicies(tenantId);
    return policies.find((p) => p.enabled) ?? null;
  }

  private async activeRulesFor(tenantId: string): Promise<{ builtin: SafetyRule[]; tenant: SafetyRule[] }> {
    const cached = this.ruleCache.get(tenantId);
    if (cached && cached.expiresAt > Date.now()) {
      return { builtin: cached.builtin, tenant: cached.tenant };
    }
    const rows = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM brand_safety_rules
       WHERE enabled = TRUE
         AND (scope = 'BUILTIN' OR tenant_id = $1::uuid)`,
      tenantId,
    );
    const mapped = rows.map(toRule);
    const builtin = mapped.filter((r) => r.scope === 'BUILTIN');
    const tenant = mapped.filter((r) => r.scope === 'TENANT');
    this.ruleCache.set(tenantId, { builtin, tenant, expiresAt: Date.now() + CACHE_TTL_MS });
    return { builtin, tenant };
  }

  private invalidateCache(tenantId: string): void {
    this.ruleCache.delete(tenantId);
  }
}

// ---------- Helpers --------------------------------------------------------

function ruleMatches(rule: SafetyRule, text: string): string | null {
  if (rule.matcher === 'KEYWORD') {
    const idx = text.toLowerCase().indexOf(rule.pattern.toLowerCase());
    if (idx < 0) return null;
    return text.slice(idx, idx + rule.pattern.length);
  }
  const re = new RegExp(rule.pattern, 'i');
  const m = re.exec(text);
  return m ? m[0] : null;
}

interface RawPolicy {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  default_action: SafetyAction;
  category_actions: Record<string, SafetyAction>;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

interface RawRule {
  id: string;
  tenant_id: string | null;
  scope: RuleScope;
  category: string;
  matcher: RuleMatcher;
  pattern: string;
  language: string;
  severity: number;
  enabled: boolean;
  created_at: Date;
}

function toPolicy(r: RawPolicy): SafetyPolicy {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    name: r.name,
    description: r.description,
    defaultAction: r.default_action,
    categoryActions: r.category_actions,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

function toRule(r: RawRule): SafetyRule {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    scope: r.scope,
    category: r.category,
    matcher: r.matcher,
    pattern: r.pattern,
    language: r.language,
    severity: r.severity,
    enabled: r.enabled,
    createdAt: r.created_at.toISOString(),
  };
}
