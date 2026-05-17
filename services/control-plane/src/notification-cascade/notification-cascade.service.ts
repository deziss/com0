import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const VALID_CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'IN_APP', 'RCS', 'VOICE'] as const;

@Injectable()
export class NotificationCascadeService {
  constructor(private readonly prisma: PrismaService) {}

  // ── Rule sets ─────────────────────────────────────────────────────────────

  async listRuleSets(projectId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT rs.id, rs.name, rs.description, rs.is_default, rs.is_active,
              rs.created_at, rs.updated_at,
              COUNT(s.id)::int AS step_count
         FROM cascade_rule_sets rs
    LEFT JOIN cascade_steps s ON s.rule_set_id = rs.id
        WHERE rs.project_id = $1
        GROUP BY rs.id ORDER BY rs.is_default DESC, rs.name`,
      projectId,
    );
  }

  async getRuleSet(id: string, projectId: string) {
    const [rs] = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM cascade_rule_sets WHERE id = $1 AND project_id = $2`, id, projectId,
    );
    if (!rs) throw new NotFoundException('Rule set not found');
    const steps = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT * FROM cascade_steps WHERE rule_set_id = $1 ORDER BY step_order`, id,
    );
    return { ...rs, steps };
  }

  @Audit('CASCADE_RULE_SET_CREATE', { resourceType: 'CASCADE_RULE_SET' })
  async createRuleSet(projectId: string, input: {
    name: string; description?: string; isDefault?: boolean;
  }) {
    if (input.isDefault) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE cascade_rule_sets SET is_default = false WHERE project_id = $1`, projectId,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO cascade_rule_sets (project_id, name, description, is_default)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      projectId, input.name, input.description ?? null, input.isDefault ?? false,
    );
    return row;
  }

  @Audit('CASCADE_RULE_SET_UPDATE', { resourceType: 'CASCADE_RULE_SET' })
  async updateRuleSet(id: string, projectId: string, input: {
    name?: string; description?: string; isDefault?: boolean; isActive?: boolean;
  }) {
    await this.getRuleSet(id, projectId);
    if (input.isDefault) {
      await this.prisma.$executeRawUnsafe(
        `UPDATE cascade_rule_sets SET is_default = false WHERE project_id = $1 AND id != $2`,
        projectId, id,
      );
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE cascade_rule_sets
          SET name        = COALESCE($3, name),
              description = COALESCE($4, description),
              is_default  = COALESCE($5, is_default),
              is_active   = COALESCE($6, is_active),
              updated_at  = now()
        WHERE id = $1 AND project_id = $2 RETURNING *`,
      id, projectId, input.name ?? null, input.description ?? null,
      input.isDefault ?? null, input.isActive ?? null,
    );
    return row;
  }

  // ── Steps ─────────────────────────────────────────────────────────────────

  async addStep(ruleSetId: string, projectId: string, input: {
    stepOrder: number; channel: string; templateId?: string;
    delaySeconds?: number; stopOnRead?: boolean; stopOnDelivered?: boolean;
    conditionJson?: Record<string, any>;
  }) {
    if (!VALID_CHANNELS.includes(input.channel as any)) {
      throw new BadRequestException(`Invalid channel: ${input.channel}`);
    }
    await this.getRuleSet(ruleSetId, projectId);
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO cascade_steps
         (rule_set_id, step_order, channel, template_id, delay_seconds,
          stop_on_read, stop_on_delivered, condition_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       ON CONFLICT (rule_set_id, step_order) DO UPDATE
         SET channel          = EXCLUDED.channel,
             template_id      = EXCLUDED.template_id,
             delay_seconds    = EXCLUDED.delay_seconds,
             stop_on_read     = EXCLUDED.stop_on_read,
             stop_on_delivered = EXCLUDED.stop_on_delivered,
             condition_json   = EXCLUDED.condition_json
       RETURNING *`,
      ruleSetId, input.stepOrder, input.channel, input.templateId ?? null,
      input.delaySeconds ?? 0, input.stopOnRead ?? true, input.stopOnDelivered ?? false,
      JSON.stringify(input.conditionJson ?? {}),
    );
    return row;
  }

  async removeStep(stepId: string, ruleSetId: string) {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM cascade_steps WHERE id = $1 AND rule_set_id = $2`, stepId, ruleSetId,
    );
  }

  // ── Contact preferences ───────────────────────────────────────────────────

  async getPreferences(projectId: string, contactId: string) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT id, channel, opt_in, opt_in_at, opt_out_at,
              quiet_hours_start, quiet_hours_end, frequency_cap_per_day, updated_at
         FROM contact_notification_preferences
        WHERE project_id = $1 AND contact_id = $2 ORDER BY channel`,
      projectId, contactId,
    );
  }

  async upsertPreference(projectId: string, contactId: string, input: {
    channel: string; optIn: boolean;
    quietHoursStart?: string; quietHoursEnd?: string;
    frequencyCapPerDay?: number;
  }) {
    if (!VALID_CHANNELS.includes(input.channel as any)) {
      throw new BadRequestException(`Invalid channel: ${input.channel}`);
    }
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO contact_notification_preferences
         (project_id, contact_id, channel, opt_in, opt_in_at, opt_out_at,
          quiet_hours_start, quiet_hours_end, frequency_cap_per_day)
       VALUES ($1,$2,$3,$4,
         CASE WHEN $4 THEN now() ELSE NULL END,
         CASE WHEN NOT $4 THEN now() ELSE NULL END,
         $5,$6,$7)
       ON CONFLICT (project_id, contact_id, channel) DO UPDATE
         SET opt_in               = EXCLUDED.opt_in,
             opt_in_at            = CASE WHEN EXCLUDED.opt_in AND NOT contact_notification_preferences.opt_in
                                         THEN now() ELSE contact_notification_preferences.opt_in_at END,
             opt_out_at           = CASE WHEN NOT EXCLUDED.opt_in AND contact_notification_preferences.opt_in
                                         THEN now() ELSE contact_notification_preferences.opt_out_at END,
             quiet_hours_start    = COALESCE(EXCLUDED.quiet_hours_start, contact_notification_preferences.quiet_hours_start),
             quiet_hours_end      = COALESCE(EXCLUDED.quiet_hours_end,   contact_notification_preferences.quiet_hours_end),
             frequency_cap_per_day = COALESCE(EXCLUDED.frequency_cap_per_day, contact_notification_preferences.frequency_cap_per_day),
             updated_at           = now()
       RETURNING *`,
      projectId, contactId, input.channel, input.optIn,
      input.quietHoursStart ?? null, input.quietHoursEnd ?? null,
      input.frequencyCapPerDay ?? null,
    );
    return row;
  }

  // ── Execution ─────────────────────────────────────────────────────────────

  async startExecution(projectId: string, input: {
    ruleSetId: string; contactId: string; triggerEvent: string;
    payloadJson?: Record<string, any>;
  }) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `INSERT INTO cascade_executions
         (project_id, rule_set_id, contact_id, trigger_event, payload_json)
       VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`,
      projectId, input.ruleSetId, input.contactId, input.triggerEvent,
      JSON.stringify(input.payloadJson ?? {}),
    );
    return row;
  }

  async completeExecution(id: string, stoppedReason?: string) {
    const [row] = await this.prisma.$queryRawUnsafe<any[]>(
      `UPDATE cascade_executions
          SET status = CASE WHEN $2 IS NOT NULL THEN 'ABORTED' ELSE 'COMPLETED' END,
              stopped_reason = $2, completed_at = now()
        WHERE id = $1 RETURNING id, status, steps_sent`,
      id, stoppedReason ?? null,
    );
    if (!row) throw new NotFoundException('Execution not found');
    return row;
  }

  async recordStepExecution(executionId: string, input: {
    stepId: string; channel: string; status: string;
    messageId?: string; skipReason?: string;
  }) {
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO cascade_step_executions
         (execution_id, step_id, channel, message_id, status, skip_reason,
          sent_at)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $5 = 'SENT' THEN now() ELSE NULL END)`,
      executionId, input.stepId, input.channel, input.messageId ?? null,
      input.status, input.skipReason ?? null,
    );
    if (input.status === 'SENT') {
      await this.prisma.$executeRawUnsafe(
        `UPDATE cascade_executions SET steps_sent = steps_sent + 1 WHERE id = $1`,
        executionId,
      );
    }
  }

  async executionStats(projectId: string, from: Date, to: Date) {
    return this.prisma.$queryRawUnsafe<any[]>(
      `SELECT status, COUNT(*) AS executions, AVG(steps_sent)::numeric(5,2) AS avg_steps
         FROM cascade_executions
        WHERE project_id = $1 AND started_at BETWEEN $2 AND $3
        GROUP BY status`,
      projectId, from, to,
    );
  }
}
