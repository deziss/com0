import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  ScheduledReportsService,
  type ReportSection,
  type ScheduledReport,
} from './scheduled-reports.service.js';
import { AnalyticsService } from '../analytics/analytics.service.js';
import { DlqService } from '../dlq/dlq.service.js';
import { MessageService } from '../messaging/message.service.js';

// Periodic renderer + mailer for scheduled digest reports.
//
// ScheduledReportsService.claimDue() returns enabled reports whose
// next_run_at has passed, sliding next_run_at ~5m ahead so a concurrent
// replica can't double-claim while we render. For each report we compute
// the requested sections from the same analytics/DLQ/cost queries the
// dashboard uses, render a self-contained HTML + text email, enqueue one
// EMAIL per recipient, then recordDelivery() — which writes the delivery
// row and sets the real next_run_at from the cron expression.
//
// Cadence: 60 s default — cron resolution is per-minute so this lands the
// report within a minute of its slot.
//
// Multi-replica safe (SKIP LOCKED on claim).
//
// Opt out with COM0_SCHEDULED_REPORTS_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 60_000;
const PERIOD_MS = 24 * 60 * 60 * 1000; // each digest covers the trailing 24h

@Injectable()
export class ScheduledReportsWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ScheduledReportsWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly reports: ScheduledReportsService,
    private readonly analytics: AnalyticsService,
    private readonly dlq: DlqService,
    private readonly messages: MessageService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_SCHEDULED_REPORTS_WORKER_DISABLED === 'true') {
      this.log.log('scheduled-reports worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`scheduled-reports worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 15_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.reports.claimDue(25);
      if (due.length === 0) {
        this.running = false;
        return;
      }
      let delivered = 0;
      let failed = 0;
      for (const report of due) {
        try {
          const res = await this.runReport(report);
          delivered += res.delivered;
          failed += res.failed;
        } catch (err) {
          // A render failure must not abort the tick or leave the row
          // unrecoverable — recordDelivery still reschedules next_run_at.
          this.log.warn(`report ${report.id} failed: ${(err as Error).message}`);
          await this.reports
            .recordDelivery({
              reportId: report.id,
              periodStart: new Date(Date.now() - PERIOD_MS).toISOString(),
              periodEnd: new Date().toISOString(),
              renderedHtml: `<p>Report render failed: ${escapeHtml((err as Error).message)}</p>`,
              renderedText: `Report render failed: ${(err as Error).message}`,
              recipients: report.recipients,
              deliveredCount: 0,
              failedCount: report.recipients.length,
            })
            .catch(() => undefined);
          failed += report.recipients.length;
        }
      }
      this.log.log(
        `scheduled-reports tick: reports=${due.length} delivered=${delivered} failed=${failed}`,
      );
    } catch (err) {
      this.log.warn(`scheduled-reports tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private async runReport(
    report: ScheduledReport,
  ): Promise<{ delivered: number; failed: number }> {
    // claimDue() returns rows without tenant/project columns mapped, so fetch
    // them from the raw row via a scoped lookup is unnecessary — the worker
    // needs them for the analytics queries. They live on the underlying row;
    // ScheduledReport omits them, so resolve from the DB once.
    const scope = await this.reports.scopeOf(report.id);
    const periodEnd = new Date();
    const periodStart = new Date(periodEnd.getTime() - PERIOD_MS);

    const sectionsHtml: string[] = [];
    const sectionsText: string[] = [];
    for (const section of report.sections) {
      const block = await this.renderSection(section, scope, periodStart, periodEnd);
      if (block) {
        sectionsHtml.push(block.html);
        sectionsText.push(block.text);
      }
    }

    const { html, text } = wrapEmail(report, periodStart, periodEnd, sectionsHtml, sectionsText);
    const subject = `${report.name} — ${periodStart.toISOString().slice(0, 10)} → ${periodEnd
      .toISOString()
      .slice(0, 10)}`;

    let delivered = 0;
    let failed = 0;
    for (const to of report.recipients) {
      try {
        await this.messages.enqueue({
          tenantId: scope.tenantId,
          projectId: scope.projectId,
          channel: 'EMAIL',
          to,
          body: { subject, html, text },
          metadata: { scheduledReportId: report.id },
        });
        delivered++;
      } catch {
        failed++;
      }
    }

    await this.reports.recordDelivery({
      reportId: report.id,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      renderedHtml: html,
      renderedText: text,
      recipients: report.recipients,
      deliveredCount: delivered,
      failedCount: failed,
    });

    return { delivered, failed };
  }

  private async renderSection(
    section: ReportSection,
    scope: { tenantId: string; projectId: string },
    from: Date,
    to: Date,
  ): Promise<{ html: string; text: string } | null> {
    const { tenantId, projectId } = scope;
    switch (section) {
      case 'volume': {
        const rows = await this.analytics.channelVolume(tenantId, projectId, {
          from,
          to,
          granularity: 'day',
        });
        return table('Volume by channel', ['date', 'channel', 'count'], rows.map((r) => [
          r.bucket instanceof Date ? r.bucket.toISOString().slice(0, 10) : String(r.bucket),
          r.channel,
          String(r.count),
        ]));
      }
      case 'deliverability': {
        const rows = await this.analytics.deliverabilityRate(tenantId, projectId, { from, to });
        return table(
          'Deliverability',
          ['channel', 'sent', 'delivered', 'failed', 'rate %'],
          rows.map((r) => [r.channel, String(r.sent), String(r.delivered), String(r.failed), r.rate]),
        );
      }
      case 'top_failures': {
        const rows = await this.dlq.list({ tenantId, projectId, limit: 10 });
        return table(
          'Top failures (DLQ)',
          ['channel', 'reason', 'attempts', 'provider error'],
          rows.map((r) => [
            r.channel,
            r.failureReason,
            String(r.attempts),
            r.providerErrorMsg ?? r.providerErrorCode ?? '—',
          ]),
        );
      }
      case 'cost': {
        const rows = await this.analytics.usageSummary(tenantId, { from, to });
        const scoped = rows.filter((r) => r.project_id === projectId);
        return table(
          'Cost by metric',
          ['metric', 'quantity', 'cost (USD)'],
          scoped.map((r) => [r.metric, String(r.total), r.cost_usd]),
        );
      }
      // sla / agents / security have no aggregation method yet — omit the
      // section rather than crash the render. Wired in when the underlying
      // queries land.
      default:
        return null;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_SCHEDULED_REPORTS_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}

// ---------- HTML / text rendering helpers --------------------------------

function table(
  title: string,
  headers: string[],
  rows: string[][],
): { html: string; text: string } {
  if (rows.length === 0) {
    return {
      html: `<h2 style="font:600 16px system-ui,sans-serif;margin:24px 0 8px">${escapeHtml(
        title,
      )}</h2><p style="color:#888;font:14px system-ui,sans-serif">No data in this period.</p>`,
      text: `## ${title}\n(no data)\n`,
    };
  }
  const th = headers
    .map(
      (h) =>
        `<th style="text-align:left;padding:6px 10px;border-bottom:2px solid #e5e7eb;font:600 13px system-ui,sans-serif">${escapeHtml(
          h,
        )}</th>`,
    )
    .join('');
  const trs = rows
    .map(
      (r) =>
        `<tr>${r
          .map(
            (c) =>
              `<td style="padding:6px 10px;border-bottom:1px solid #f0f0f0;font:13px system-ui,sans-serif">${escapeHtml(
                c,
              )}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  const html = `<h2 style="font:600 16px system-ui,sans-serif;margin:24px 0 8px">${escapeHtml(
    title,
  )}</h2><table style="border-collapse:collapse;width:100%"><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`;

  const colW = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const fmt = (cols: string[]) =>
    cols.map((c, i) => (c ?? '').padEnd(colW[i])).join('  ');
  const text = `## ${title}\n${fmt(headers)}\n${rows.map(fmt).join('\n')}\n`;
  return { html, text };
}

function wrapEmail(
  report: ScheduledReport,
  from: Date,
  to: Date,
  sectionsHtml: string[],
  sectionsText: string[],
): { html: string; text: string } {
  const period = `${from.toISOString().slice(0, 16)}Z → ${to.toISOString().slice(0, 16)}Z`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#fafafa">
  <div style="max-width:680px;margin:0 auto;background:#fff;border:1px solid #eee;border-radius:12px;padding:28px">
    <h1 style="font:700 22px system-ui,sans-serif;margin:0 0 4px">${escapeHtml(report.name)}</h1>
    <p style="color:#888;font:13px system-ui,sans-serif;margin:0 0 8px">${escapeHtml(period)}</p>
    ${sectionsHtml.join('\n') || '<p style="font:14px system-ui,sans-serif">No sections selected.</p>'}
    <p style="color:#aaa;font:12px system-ui,sans-serif;margin-top:32px">Automated digest from Com0.</p>
  </div></body></html>`;
  const text = `${report.name}\n${period}\n\n${
    sectionsText.join('\n') || '(no sections)'
  }\n\nAutomated digest from Com0.`;
  return { html, text };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
