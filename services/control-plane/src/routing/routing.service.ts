// Inbound conversation routing engine.
//
// The dispatcher calls `decide()` for every inbound message; we walk
// the project's enabled rules in priority order and return the first
// matching action. If nothing matches, the conversation lands in the
// default project queue.
//
// Match grammar (intentionally small — we want this readable, not Turing-complete):
//
//   { "all": [ <clause>, ... ] }     // AND
//   { "any": [ <clause>, ... ] }     // OR
//   { "channel": "EMAIL" }
//   { "to": "support@acme.com" }     // exact match
//   { "fromContains": "@acme.com" }  // substring
//   { "subjectContains": "refund" }
//   { "bodyContains": "stop" }
//   { "businessHours": true }        // local-time gate (Mon-Fri 9-17 in project tz)
//   { "channelIn": ["SMS","WHATSAPP"] }
//   { "regex": { "field": "body", "pattern": "..." } }

import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { SnapshotsService } from '../resource-versioning/snapshots.service.js';

export type Channel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'VOICE' | 'RCS';

export interface InboundEnvelope {
  channel: Channel;
  to: string;
  from: string;
  subject?: string;
  body?: string;
  contactSegment?: string;
  receivedAt?: string;       // ISO; defaults to now()
  projectTimezone?: string;  // e.g. "America/New_York"
}

export type MatchExpr =
  | { all: MatchExpr[] }
  | { any: MatchExpr[] }
  | { channel: Channel }
  | { channelIn: Channel[] }
  | { to: string }
  | { fromContains: string }
  | { subjectContains: string }
  | { bodyContains: string }
  | { businessHours: boolean }
  | { regex: { field: 'body' | 'subject' | 'from'; pattern: string } };

export type Action =
  | { kind: 'ASSIGN_TEAM'; teamId: string }
  | { kind: 'ASSIGN_AGENT'; agentId: string }
  | { kind: 'ASSIGN_QUEUE'; queueName: string }
  | { kind: 'TAG'; tags: string[] }
  | { kind: 'AUTO_RESPOND'; templateId: string }
  | { kind: 'DROP' };

export interface RoutingRule {
  id: string;
  tenantId: string;
  projectId: string;
  name: string;
  description: string | null;
  priority: number;
  enabled: boolean;
  match: MatchExpr;
  action: Action;
  matchCount: number;
  lastMatchedAt: string | null;
  createdAt: string;
}

export interface Decision {
  ruleId: string | null;
  action: Action;
  matched: boolean;
}

@Injectable()
export class RoutingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly snapshots: SnapshotsService,
  ) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string, projectId: string): Promise<RoutingRule[]> {
    type Row = RawRule;
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM inbound_routing_rules
       WHERE tenant_id = $1::uuid AND project_id = $2::uuid
       ORDER BY priority ASC, created_at ASC`,
      tenantId,
      projectId,
    );
    return rows.map(toRule);
  }

  async get(tenantId: string, id: string): Promise<RoutingRule> {
    const rows = await this.prisma.$queryRawUnsafe<RawRule[]>(
      `SELECT * FROM inbound_routing_rules
       WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      tenantId,
      id,
    );
    if (!rows[0]) throw new NotFoundException('routing rule not found');
    return toRule(rows[0]);
  }

  async create(input: {
    tenantId: string;
    projectId: string;
    name: string;
    description?: string;
    priority?: number;
    match: MatchExpr;
    action: Action;
  }): Promise<RoutingRule> {
    validate(input.match, input.action);
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO inbound_routing_rules
        (id, tenant_id, project_id, name, description, priority, match_json, action_json)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      id,
      input.tenantId,
      input.projectId,
      input.name,
      input.description ?? null,
      input.priority ?? 100,
      JSON.stringify(input.match),
      JSON.stringify(input.action),
    );
    return this.get(input.tenantId, id);
  }

  async update(
    tenantId: string,
    id: string,
    patch: Partial<{
      name: string;
      description: string | null;
      priority: number;
      enabled: boolean;
      match: MatchExpr;
      action: Action;
    }>,
  ): Promise<RoutingRule> {
    const current = await this.get(tenantId, id);
    // PRE_EDIT snapshot — routing rule misconfigurations strand inbound
    // traffic until reverted; the snapshot is the explicit rollback path.
    await this.snapshots
      .snapshot({
        tenantId,
        projectId: (current as unknown as Record<string, unknown>).projectId as string,
        resourceType: 'ROUTING_RULE',
        resourceId: id,
        snapshot: current as unknown as Record<string, unknown>,
        reason: 'PRE_EDIT',
        notes: 'before routing-rule update',
      })
      .catch(() => undefined);
    const next = {
      name: patch.name ?? current.name,
      description: patch.description ?? current.description,
      priority: patch.priority ?? current.priority,
      enabled: patch.enabled ?? current.enabled,
      match: patch.match ?? current.match,
      action: patch.action ?? current.action,
    };
    validate(next.match, next.action);
    await this.prisma.$executeRawUnsafe(
      `UPDATE inbound_routing_rules
       SET name = $1, description = $2, priority = $3, enabled = $4,
           match_json = $5::jsonb, action_json = $6::jsonb, updated_at = now()
       WHERE id = $7::uuid`,
      next.name,
      next.description,
      next.priority,
      next.enabled,
      JSON.stringify(next.match),
      JSON.stringify(next.action),
      id,
    );
    return this.get(tenantId, id);
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.get(tenantId, id);
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM inbound_routing_rules WHERE id = $1::uuid`,
      id,
    );
  }

  // Reorder by sending the new priority list. Easier UX than per-row PATCH.
  async reorder(tenantId: string, projectId: string, idsInOrder: string[]): Promise<void> {
    await this.prisma.$transaction(
      idsInOrder.map((id, idx) => {
        return this.prisma.$executeRawUnsafe(
          `UPDATE inbound_routing_rules
           SET priority = $1, updated_at = now()
           WHERE id = $2::uuid AND tenant_id = $3::uuid AND project_id = $4::uuid`,
          (idx + 1) * 10,
          id,
          tenantId,
          projectId,
        );
      }),
    );
  }

  // ---------- Decision (hot path) -----------------------------------------

  async decide(
    tenantId: string,
    projectId: string,
    envelope: InboundEnvelope,
  ): Promise<Decision> {
    const rules = await this.list(tenantId, projectId);
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (matches(rule.match, envelope)) {
        // Fire-and-forget telemetry update.
        this.prisma
          .$executeRawUnsafe(
            `UPDATE inbound_routing_rules
             SET match_count = match_count + 1, last_matched_at = now()
             WHERE id = $1::uuid`,
            rule.id,
          )
          .catch(() => {
            /* telemetry; never block on it */
          });
        return { ruleId: rule.id, action: rule.action, matched: true };
      }
    }
    return {
      ruleId: null,
      action: { kind: 'ASSIGN_QUEUE', queueName: 'default' },
      matched: false,
    };
  }

  // For the dashboard's rule-builder: lets operators paste a sample
  // envelope and see which rule (if any) matches without needing to
  // wait for a real inbound to come in.
  async simulate(
    tenantId: string,
    projectId: string,
    envelope: InboundEnvelope,
  ): Promise<{ ruleId: string | null; ruleName: string | null; action: Action; matched: boolean }> {
    const rules = await this.list(tenantId, projectId);
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (matches(rule.match, envelope)) {
        return { ruleId: rule.id, ruleName: rule.name, action: rule.action, matched: true };
      }
    }
    return {
      ruleId: null,
      ruleName: null,
      action: { kind: 'ASSIGN_QUEUE', queueName: 'default' },
      matched: false,
    };
  }
}

// ---------- Helpers ----------------------------------------------------------

interface RawRule {
  id: string;
  tenant_id: string;
  project_id: string;
  name: string;
  description: string | null;
  priority: number;
  enabled: boolean;
  match_json: MatchExpr;
  action_json: Action;
  match_count: bigint | number;
  last_matched_at: Date | null;
  created_at: Date;
}

function toRule(r: RawRule): RoutingRule {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    projectId: r.project_id,
    name: r.name,
    description: r.description,
    priority: r.priority,
    enabled: r.enabled,
    match: r.match_json,
    action: r.action_json,
    matchCount: typeof r.match_count === 'bigint' ? Number(r.match_count) : r.match_count,
    lastMatchedAt: r.last_matched_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

function validate(match: MatchExpr, action: Action): void {
  // Reject obvious typos before they wreak silent havoc on the hot path.
  if (!match || typeof match !== 'object') {
    throw new BadRequestException('match must be an object');
  }
  if (!action || typeof action !== 'object' || !('kind' in action)) {
    throw new BadRequestException('action.kind is required');
  }
  const known = ['ASSIGN_TEAM', 'ASSIGN_AGENT', 'ASSIGN_QUEUE', 'TAG', 'AUTO_RESPOND', 'DROP'];
  if (!known.includes(action.kind)) {
    throw new BadRequestException(`unknown action.kind: ${action.kind}`);
  }
  // Light depth check on match — we don't allow JSONLogic-arbitrary recursion.
  walkMatch(match, 0);
}

function walkMatch(expr: MatchExpr, depth: number): void {
  if (depth > 6) throw new BadRequestException('match expression too deep');
  if ('all' in expr) {
    for (const c of expr.all) walkMatch(c, depth + 1);
    return;
  }
  if ('any' in expr) {
    for (const c of expr.any) walkMatch(c, depth + 1);
    return;
  }
  // Leaf — fine.
}

export function matches(expr: MatchExpr, env: InboundEnvelope): boolean {
  if ('all' in expr) return expr.all.every((c) => matches(c, env));
  if ('any' in expr) return expr.any.some((c) => matches(c, env));
  if ('channel' in expr) return env.channel === expr.channel;
  if ('channelIn' in expr) return expr.channelIn.includes(env.channel);
  if ('to' in expr) return env.to === expr.to;
  if ('fromContains' in expr) return env.from.toLowerCase().includes(expr.fromContains.toLowerCase());
  if ('subjectContains' in expr)
    return (env.subject ?? '').toLowerCase().includes(expr.subjectContains.toLowerCase());
  if ('bodyContains' in expr)
    return (env.body ?? '').toLowerCase().includes(expr.bodyContains.toLowerCase());
  if ('businessHours' in expr) return inBusinessHours(env) === expr.businessHours;
  if ('regex' in expr) {
    const value =
      expr.regex.field === 'body'
        ? (env.body ?? '')
        : expr.regex.field === 'subject'
          ? (env.subject ?? '')
          : env.from;
    try {
      return new RegExp(expr.regex.pattern, 'i').test(value);
    } catch {
      return false;
    }
  }
  return false;
}

function inBusinessHours(env: InboundEnvelope): boolean {
  const tz = env.projectTimezone ?? 'UTC';
  const at = env.receivedAt ? new Date(env.receivedAt) : new Date();
  // Cheap formatter that doesn't pull a 200KB tz library — the dispatcher
  // only needs hour-of-day in tz, and Intl handles it natively in Node.
  const fmt = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    weekday: 'short',
    hour12: false,
    timeZone: tz,
  });
  const parts = fmt.formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const day = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const isWeekday = !['Sat', 'Sun'].includes(day);
  return isWeekday && hour >= 9 && hour < 17;
}
