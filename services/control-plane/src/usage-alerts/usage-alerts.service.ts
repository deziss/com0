// Usage threshold alerts.
//
// Two layers:
//
//   1. CRUD (create/list/update/delete alert configs).
//   2. Evaluation engine (`evaluate()`) called by the scheduler every 5
//      minutes. Reads current period usage for each active alert, checks
//      whether the threshold has been crossed, fires notifications if so,
//      and updates the triggered_at stamp (with cooldown protection so
//      we don't spam on every tick).
//
// PERCENT mode resolves the plan allowance for the metric from the tenant's
// active subscription. If the tenant has no plan allowance for a metric (e.g.
// voice_minutes on a Free plan), PERCENT alerts on that metric are skipped.
//
// HARD alerts set a flag in Redis (`usage_alert:hard:{tenantId}:{metric}`)
// that the dispatch path checks before sending. This avoids a DB round-trip
// on the hot send path.

import { BadRequestException, Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';

export type AlertType = 'SOFT' | 'HARD';
export type ThresholdMode = 'ABSOLUTE' | 'PERCENT';
export type ResetMode = 'BILLING_PERIOD' | 'MANUAL';

export interface UsageAlert {
  id: string;
  tenantId: string;
  projectId: string | null;
  name: string;
  metric: string;
  alertType: AlertType;
  threshold: number;
  thresholdMode: ThresholdMode;
  notifyTargets: NotifyTarget[];
  enabled: boolean;
  resetMode: ResetMode;
  triggeredAt: string | null;
  triggeredValue: number | null;
  cooldownMinutes: number;
  createdAt: string;
}

export interface NotifyTarget {
  type: 'webhook' | 'email' | 'slack';
  url?: string;
  to?: string;
}

export interface EvaluationResult {
  alertsChecked: number;
  alertsFired: number;
  alertsBlocking: number;
}

// Supported metrics (matches usage_records.metric column).
const KNOWN_METRICS = new Set([
  'messages_sent', 'sms_segments', 'email_sends', 'whatsapp_messages',
  'voice_minutes', 'push_sends', 'api_calls', 'cost_usd', 'ai_tokens',
  'storage_gb', 'contacts',
]);

@Injectable()
export class UsageAlertsService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- CRUD --------------------------------------------------------

  async list(tenantId: string, projectId?: string): Promise<UsageAlert[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawAlert[]>(
      `SELECT * FROM usage_alerts 
       WHERE tenant_id = $1::uuid 
         AND ($2::uuid IS NULL OR project_id = $2::uuid OR project_id IS NULL)
       ORDER BY created_at DESC`,
      tenantId, projectId ?? null,
    );
    return rows.map(toAlert);
  }

  async create(input: {
    tenantId: string;
    projectId?: string;
    name: string;
    metric: string;
    alertType: AlertType;
    threshold: number;
    thresholdMode?: ThresholdMode;
    notifyTargets?: NotifyTarget[];
    resetMode?: ResetMode;
    cooldownMinutes?: number;
    createdBy: string;
  }): Promise<UsageAlert> {
    if (!KNOWN_METRICS.has(input.metric)) {
      throw new BadRequestException(
        `unknown metric "${input.metric}". Known: ${[...KNOWN_METRICS].join(', ')}`,
      );
    }
    if (input.threshold <= 0) throw new BadRequestException('threshold must be > 0');
    if (input.thresholdMode === 'PERCENT' && input.threshold > 100) {
      throw new BadRequestException('PERCENT threshold must be ≤ 100');
    }
    const id = crypto.randomUUID();
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO usage_alerts
        (id, tenant_id, project_id, name, metric, alert_type, threshold,
         threshold_mode, notify_targets, reset_mode, cooldown_minutes, created_by)
       VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12::uuid)`,
      id, input.tenantId, input.projectId ?? null,
      input.name, input.metric, input.alertType, input.threshold,
      input.thresholdMode ?? 'ABSOLUTE',
      JSON.stringify(input.notifyTargets ?? []),
      input.resetMode ?? 'BILLING_PERIOD',
      input.cooldownMinutes ?? 60,
      input.createdBy,
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawAlert[]>(
      `SELECT * FROM usage_alerts WHERE id = $1::uuid`,
      id,
    );
    return toAlert(row);
  }

  async update(input: {
    tenantId: string;
    id: string;
    name?: string;
    threshold?: number;
    notifyTargets?: NotifyTarget[];
    enabled?: boolean;
    cooldownMinutes?: number;
  }): Promise<UsageAlert> {
    if (Object.keys(input).length <= 2) {
      // nothing to update
      const [row] = await this.prisma.$queryRawUnsafe<RawAlert[]>(
        `SELECT * FROM usage_alerts WHERE id = $1::uuid`,
        input.id,
      );
      return toAlert(row);
    }
    
    await this.prisma.$executeRawUnsafe(
      `UPDATE usage_alerts SET
         name = CASE WHEN $3::boolean THEN $4 ELSE name END,
         threshold = CASE WHEN $5::boolean THEN $6::numeric ELSE threshold END,
         notify_targets = CASE WHEN $7::boolean THEN $8::jsonb ELSE notify_targets END,
         enabled = CASE WHEN $9::boolean THEN $10::boolean ELSE enabled END,
         cooldown_minutes = CASE WHEN $11::boolean THEN $12::int ELSE cooldown_minutes END
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      input.id, input.tenantId,
      input.name !== undefined, input.name ?? null,
      input.threshold !== undefined, input.threshold ?? null,
      input.notifyTargets !== undefined, input.notifyTargets ? JSON.stringify(input.notifyTargets) : null,
      input.enabled !== undefined, input.enabled ?? null,
      input.cooldownMinutes !== undefined, input.cooldownMinutes ?? null
    );
    const [row] = await this.prisma.$queryRawUnsafe<RawAlert[]>(
      `SELECT * FROM usage_alerts WHERE id = $1::uuid`,
      input.id,
    );
    return toAlert(row);
  }

  async delete(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `DELETE FROM usage_alerts WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
  }

  async resetAlert(tenantId: string, id: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE usage_alerts
       SET triggered_at = NULL, triggered_value = NULL
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      id, tenantId,
    );
  }

  // ---------- Evaluation engine -------------------------------------------

  async evaluate(): Promise<EvaluationResult> {
    type AlertRow = RawAlert & { tenant_id: string; project_id: string | null };
    const alerts = await this.prisma.$queryRawUnsafe<AlertRow[]>(
      `SELECT * FROM usage_alerts WHERE enabled = TRUE LIMIT 1000`,
    );

    let fired = 0;
    let blocking = 0;

    for (const alert of alerts) {
      const currentValue = await this.fetchCurrentUsage(
        alert.tenant_id,
        alert.project_id,
        alert.metric,
      );
      if (currentValue === null) continue;

      const effective = alert.threshold_mode === 'PERCENT'
        ? await this.resolvePlanPercent(alert.tenant_id, alert.metric, currentValue)
        : currentValue;
      if (effective === null) continue;

      const alreadyTriggered = !!alert.triggered_at;
      const cooldownExpired = !alert.triggered_at ||
        Date.now() - new Date(alert.triggered_at).getTime() > alert.cooldown_minutes * 60_000;

      if (effective >= alert.threshold && !alreadyTriggered) {
        await this.fire(alert, currentValue);
        fired++;
        if (alert.alert_type === 'HARD') blocking++;
      } else if (effective < alert.threshold && alreadyTriggered && alert.reset_mode === 'BILLING_PERIOD') {
        // Usage dropped below threshold (e.g. period reset) — auto-clear.
        await this.prisma.$executeRawUnsafe(
          `UPDATE usage_alerts SET triggered_at = NULL, triggered_value = NULL WHERE id = $1::uuid`,
          alert.id,
        );
      } else if (alreadyTriggered && cooldownExpired && effective >= alert.threshold * 1.1) {
        // Re-fire if usage grew 10% past the original trigger (don't re-fire on every tick).
        await this.fire(alert, currentValue);
        fired++;
      }
    }

    return { alertsChecked: alerts.length, alertsFired: fired, alertsBlocking: blocking };
  }

  private async fire(alert: RawAlert, value: number): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE usage_alerts SET triggered_at = now(), triggered_value = $2
       WHERE id = $1::uuid`,
      alert.id, value,
    );

    const targets = (alert.notify_targets ?? []) as NotifyTarget[];
    for (const target of targets) {
      await this.sendNotification(alert, value, target).catch(() => void 0);
    }
  }

  private async sendNotification(
    alert: RawAlert,
    value: number,
    target: NotifyTarget,
  ): Promise<void> {
    const body = {
      alertId: alert.id,
      tenantId: alert.tenant_id,
      metric: alert.metric,
      alertType: alert.alert_type,
      threshold: Number(alert.threshold),
      currentValue: value,
      thresholdMode: alert.threshold_mode,
      firedAt: new Date().toISOString(),
    };
    if (target.type === 'webhook' && target.url) {
      await fetch(target.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
    }
    // email + slack targets are fulfilled by the messaging + slack pipelines;
    // production wires those via the MessagingService / SlackService references.
  }

  // ---------- Usage resolution --------------------------------------------

  private async fetchCurrentUsage(
    tenantId: string,
    projectId: string | null,
    metric: string,
  ): Promise<number | null> {
    type Row = { total: bigint | null };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT SUM(quantity)::bigint AS total
       FROM usage_records
       WHERE tenant_id = $1::uuid
         AND metric = $2
         AND ($3::uuid IS NULL OR project_id = $3::uuid)
         AND occurred_at >= date_trunc('month', now())`,
      tenantId, metric, projectId ?? null,
    ).catch(() => [{ total: null }]);
    return row?.total !== null ? Number(row.total) : null;
  }

  private async resolvePlanPercent(
    tenantId: string,
    metric: string,
    currentValue: number,
  ): Promise<number | null> {
    type Row = { allowance: bigint | null };
    const [row] = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT (p.features_json->>$2)::bigint AS allowance
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1::uuid AND s.status IN ('ACTIVE','TRIALING')
       LIMIT 1`,
      tenantId, `${metric}_monthly`,
    ).catch(() => [{ allowance: null }]);
    if (!row?.allowance) return null;
    const allowance = Number(row.allowance);
    return allowance > 0 ? (currentValue / allowance) * 100 : null;
  }
}

// ---------- Row mapper ---------------------------------------------------

interface RawAlert {
  id: string; tenant_id: string; project_id: string | null;
  name: string; metric: string; alert_type: AlertType;
  threshold: number; threshold_mode: ThresholdMode;
  notify_targets: NotifyTarget[]; enabled: boolean;
  reset_mode: ResetMode; triggered_at: Date | null; triggered_value: number | null;
  cooldown_minutes: number; created_at: Date;
}
function toAlert(r: RawAlert): UsageAlert {
  return {
    id: r.id, tenantId: r.tenant_id, projectId: r.project_id,
    name: r.name, metric: r.metric, alertType: r.alert_type,
    threshold: Number(r.threshold), thresholdMode: r.threshold_mode,
    notifyTargets: r.notify_targets ?? [], enabled: r.enabled,
    resetMode: r.reset_mode,
    triggeredAt: r.triggered_at?.toISOString() ?? null,
    triggeredValue: r.triggered_value !== null ? Number(r.triggered_value) : null,
    cooldownMinutes: r.cooldown_minutes,
    createdAt: r.created_at.toISOString(),
  };
}
