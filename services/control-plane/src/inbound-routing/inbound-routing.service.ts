import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type InboundAction =
  | 'WEBHOOK'
  | 'AGENT_INBOX'
  | 'IVR_FLOW'
  | 'AUTO_REPLY'
  | 'AI_AGENT'
  | 'BLOCK';

export type MatchMode = 'ALL' | 'ANY';

interface CreateRuleInput {
  tenantId: string;
  projectId: string;
  channel: string;
  name: string;
  description?: string;
  priority?: number;
  matchMode?: MatchMode;
  keyword?: string;
  bodyRegex?: string;
  senderCountries?: string[];
  senderPrefix?: string;
  timeWindow?: string;
  daysOfWeek?: number;
  action: InboundAction;
  webhookId?: string;
  ivrFlowId?: string;
  autoReplyTemplateId?: string;
  aiAgentId?: string;
  fallthroughOnError?: boolean;
}

interface TestPayload {
  fromNumber?: string;
  toNumber?: string;
  body?: string;
  country?: string;
  channel?: string;
  localTime?: string;
  dayOfWeek?: number;
}

interface Row { [key: string]: unknown }

@Injectable()
export class InboundRoutingService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Rule CRUD ----------------------------------------------------

  listRules(projectId: string, channel?: string) {
    if (channel) {
      return this.prisma.$queryRawUnsafe<Row[]>(
        `SELECT * FROM inbound_routing_rules
         WHERE project_id = $1 AND channel = $2
         ORDER BY priority ASC, created_at`,
        projectId, channel,
      );
    }
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM inbound_routing_rules
       WHERE project_id = $1 ORDER BY channel, priority ASC`,
      projectId,
    );
  }

  async getRule(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM inbound_routing_rules WHERE id = $1 AND tenant_id = $2`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Rule not found');
    return rows[0];
  }

  async createRule(input: CreateRuleInput) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO inbound_routing_rules
         (tenant_id, project_id, channel, name, description, priority,
          match_mode, keyword, body_regex, sender_countries, sender_prefix,
          time_window, days_of_week, action, webhook_id, ivr_flow_id,
          auto_reply_template_id, ai_agent_id, fallthrough_on_error)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       RETURNING *`,
      input.tenantId,
      input.projectId,
      input.channel,
      input.name,
      input.description ?? null,
      input.priority ?? 100,
      input.matchMode ?? 'ALL',
      input.keyword ?? null,
      input.bodyRegex ?? null,
      input.senderCountries ?? null,
      input.senderPrefix ?? null,
      input.timeWindow ?? null,
      input.daysOfWeek ?? null,
      input.action,
      input.webhookId ?? null,
      input.ivrFlowId ?? null,
      input.autoReplyTemplateId ?? null,
      input.aiAgentId ?? null,
      input.fallthroughOnError ?? true,
    );
    return rows[0];
  }

  async updateRule(id: string, tenantId: string, patch: Partial<CreateRuleInput>) {
    const sets: string[] = [];
    const params: unknown[] = [id, tenantId];
    let i = 3;
    const map: Record<string, string> = {
      name: 'name', description: 'description', priority: 'priority',
      matchMode: 'match_mode', keyword: 'keyword', bodyRegex: 'body_regex',
      senderCountries: 'sender_countries', senderPrefix: 'sender_prefix',
      timeWindow: 'time_window', daysOfWeek: 'days_of_week', action: 'action',
      webhookId: 'webhook_id', ivrFlowId: 'ivr_flow_id',
      autoReplyTemplateId: 'auto_reply_template_id', aiAgentId: 'ai_agent_id',
      fallthroughOnError: 'fallthrough_on_error', enabled: 'enabled',
    };
    for (const [key, col] of Object.entries(map)) {
      if (key in patch) { sets.push(`${col} = $${i++}`); params.push((patch as Record<string, unknown>)[key]); }
    }
    if (!sets.length) return this.getRule(id, tenantId);
    sets.push('updated_at = now()');
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `UPDATE inbound_routing_rules SET ${sets.join(', ')}
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      ...params,
    );
    if (!rows.length) throw new NotFoundException('Rule not found');
    return rows[0];
  }

  async deleteRule(id: string, tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `DELETE FROM inbound_routing_rules WHERE id = $1 AND tenant_id = $2 RETURNING id`,
      id, tenantId,
    );
    if (!rows.length) throw new NotFoundException('Rule not found');
  }

  // ---------- Evaluate (hot-path, called by inbound-receiver) --------------

  async evaluate(projectId: string, channel: string, payload: TestPayload): Promise<{
    matched: boolean;
    ruleId: string | null;
    action: InboundAction | null;
    rule: Row | null;
  }> {
    const rules = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM inbound_routing_rules
       WHERE project_id = $1 AND channel = $2 AND enabled = TRUE
       ORDER BY priority ASC`,
      projectId, channel,
    );

    for (const rule of rules) {
      if (this.matchesRule(rule, payload)) {
        return {
          matched: true,
          ruleId: rule['id'] as string,
          action: rule['action'] as InboundAction,
          rule,
        };
      }
    }
    return { matched: false, ruleId: null, action: null, rule: null };
  }

  private matchesRule(rule: Row, payload: TestPayload): boolean {
    const conditions: boolean[] = [];
    const mode = rule['match_mode'] as MatchMode;

    if (rule['keyword']) {
      conditions.push(
        (payload.body ?? '').toLowerCase().includes((rule['keyword'] as string).toLowerCase()),
      );
    }

    if (rule['body_regex']) {
      try {
        conditions.push(new RegExp(rule['body_regex'] as string, 'i').test(payload.body ?? ''));
      } catch {
        conditions.push(false);
      }
    }

    if (rule['sender_countries'] && (rule['sender_countries'] as string[]).length) {
      conditions.push((rule['sender_countries'] as string[]).includes(payload.country ?? ''));
    }

    if (rule['sender_prefix']) {
      conditions.push((payload.fromNumber ?? '').startsWith(rule['sender_prefix'] as string));
    }

    if (rule['time_window'] && payload.localTime) {
      const [start, end] = (rule['time_window'] as string).split('-');
      conditions.push(payload.localTime >= start && payload.localTime <= end);
    }

    if (rule['days_of_week'] != null && payload.dayOfWeek != null) {
      const mask = rule['days_of_week'] as number;
      conditions.push(!!(mask & (1 << (payload.dayOfWeek - 1))));
    }

    if (!conditions.length) return true; // catch-all

    return mode === 'ALL' ? conditions.every(Boolean) : conditions.some(Boolean);
  }

  // ---------- Test endpoint ------------------------------------------------

  async testRule(projectId: string, tenantId: string, payload: TestPayload) {
    const channel = payload.channel ?? 'sms';
    const result = await this.evaluate(projectId, channel, payload);
    const log: unknown[] = [];

    const rules = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT id, name, priority, action FROM inbound_routing_rules
       WHERE project_id = $1 AND channel = $2 AND enabled = TRUE
       ORDER BY priority ASC`,
      projectId, channel,
    );
    for (const r of rules) {
      log.push({
        ruleId: r['id'],
        name: r['name'],
        priority: r['priority'],
        matched: this.matchesRule(r, payload),
      });
    }

    const testRow = await this.prisma.$queryRawUnsafe<Row[]>(
      `INSERT INTO inbound_routing_test_results
         (project_id, test_payload, matched_rule_id, matched_action, evaluation_log)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      projectId,
      JSON.stringify(payload),
      result.ruleId ?? null,
      result.action ?? null,
      JSON.stringify(log),
    );
    return { ...result, log, testResultId: testRow[0]?.['id'] };
  }

  listTestResults(projectId: string, limit = 20) {
    return this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT * FROM inbound_routing_test_results
       WHERE project_id = $1 ORDER BY tested_at DESC LIMIT $2`,
      projectId, limit,
    );
  }
}
