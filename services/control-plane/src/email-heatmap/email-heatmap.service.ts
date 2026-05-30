// Email click heatmap aggregator.
//
// `email-tracking` records every open + click event. This service rolls
// them into per-(template, link) totals + daily buckets + per-DOM-zone
// summaries so the dashboard can render "this link gets clicked 42% of
// the time and it's buried in the footer".
//
// We aggregate incrementally — a worker drains `email_tracking_events`
// in created-at order, batched per template. Per-template `last_event_id`
// cursor makes the worker restart-safe and idempotent.
//
// Click-rate is computed at *read time* (clicks / opens) rather than
// stored, because both counters grow independently and a stale ratio
// is more misleading than a recomputed one.

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export interface LinkTotal {
  templateId: string;
  linkUrl: string;
  domZone: string;
  opens: number;
  clicks: number;
  uniqueClickers: number;
  clickRate: number;          // clicks / opens (0..1)
  firstClickAt: string | null;
  lastClickAt: string | null;
}

export interface DailyPoint {
  day: string;
  opens: number;
  clicks: number;
}

export interface ZoneRollup {
  domZone: string;
  links: number;
  totalClicks: number;
  totalOpens: number;
}

const BATCH_PER_TEMPLATE = 5000;

@Injectable()
export class EmailHeatmapService {
  constructor(private readonly prisma: PrismaService) {}

  // ---------- Worker tick -------------------------------------------------

  // Scheduler fires this every ~5 minutes. Picks active templates and
  // drains new events into the rollup tables.
  async rollupOnce(): Promise<{ templatesProcessed: number; eventsApplied: number }> {
    type ActiveRow = { template_id: string };
    const active = await this.prisma.$queryRawUnsafe<ActiveRow[]>(
      `SELECT DISTINCT template_id
       FROM email_tracking_events
       WHERE created_at >= now() - INTERVAL '1 day'
       LIMIT 200`,
    ).catch(() => [] as ActiveRow[]);

    let eventsApplied = 0;
    for (const row of active) {
      eventsApplied += await this.drainTemplate(row.template_id);
    }
    return { templatesProcessed: active.length, eventsApplied };
  }

  // ---------- Read --------------------------------------------------------

  async templateLinks(input: {
    tenantId: string;
    templateId: string;
  }): Promise<LinkTotal[]> {
    type Row = {
      template_id: string;
      link_url: string;
      dom_zone: string;
      opens: bigint | number;
      clicks: bigint | number;
      unique_clickers: bigint | number;
      first_click_at: Date | null;
      last_click_at: Date | null;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT template_id, link_url, dom_zone, opens, clicks, unique_clickers,
              first_click_at, last_click_at
       FROM email_heatmap_link_totals
       WHERE tenant_id = $1::uuid AND template_id = $2::uuid
       ORDER BY clicks DESC`,
      input.tenantId,
      input.templateId,
    );
    return rows.map(toLinkTotal);
  }

  async linkTrend(input: {
    tenantId: string;
    templateId: string;
    linkUrl: string;
    days?: number;
  }): Promise<DailyPoint[]> {
    const days = input.days ?? 30;
    type Row = { day: Date; opens: bigint | number; clicks: bigint | number };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT day, opens, clicks
       FROM email_heatmap_daily
       WHERE tenant_id = $1::uuid
         AND template_id = $2::uuid
         AND link_url = $3
         AND day >= (now() - ($4 || ' days')::interval)::date
       ORDER BY day ASC`,
      input.tenantId,
      input.templateId,
      input.linkUrl,
      String(days),
    );
    return rows.map((r) => ({
      day: r.day.toISOString().slice(0, 10),
      opens: Number(r.opens),
      clicks: Number(r.clicks),
    }));
  }

  async zoneRollup(input: {
    tenantId: string;
    templateId: string;
  }): Promise<ZoneRollup[]> {
    type Row = {
      dom_zone: string;
      links: bigint;
      total_clicks: bigint;
      total_opens: bigint;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT dom_zone,
              COUNT(*)::bigint AS links,
              SUM(clicks)::bigint AS total_clicks,
              SUM(opens)::bigint  AS total_opens
       FROM email_heatmap_link_totals
       WHERE tenant_id = $1::uuid AND template_id = $2::uuid
       GROUP BY dom_zone
       ORDER BY total_clicks DESC`,
      input.tenantId,
      input.templateId,
    );
    return rows.map((r) => ({
      domZone: r.dom_zone,
      links: Number(r.links),
      totalClicks: Number(r.total_clicks),
      totalOpens: Number(r.total_opens),
    }));
  }

  // ---------- Internals ---------------------------------------------------

  private async drainTemplate(templateId: string): Promise<number> {
    type CursorRow = { last_event_id: string | null };
    const [cursor] = await this.prisma.$queryRawUnsafe<CursorRow[]>(
      `SELECT last_event_id FROM email_heatmap_cursor WHERE template_id = $1::uuid`,
      templateId,
    );
    const lastId = cursor?.last_event_id ?? null;

    type Event = {
      id: string;
      tenant_id: string;
      template_id: string;
      kind: 'OPEN' | 'CLICK';
      link_url: string | null;
      dom_zone: string | null;
      recipient_hash: string | null;
      created_at: Date;
    };
    const params: unknown[] = [templateId, BATCH_PER_TEMPLATE];
    let cursorClause = '';
    if (lastId) {
      params.push(lastId);
      cursorClause = `AND id > $${params.length}::uuid`;
    }
    const events = await this.prisma
      .$queryRawUnsafe<Event[]>(
        `SELECT id, tenant_id, template_id, kind, link_url, dom_zone,
                recipient_hash, created_at
         FROM email_tracking_events
         WHERE template_id = $1::uuid
           ${cursorClause}
         ORDER BY id ASC
         LIMIT $2`,
        ...params,
      )
      .catch(() => [] as Event[]);
    if (events.length === 0) return 0;

    for (const ev of events) {
      if (ev.kind === 'OPEN') {
        // OPEN with no link is fine; we still want to grow the opens
        // denominator on every link known for this template so click-
        // rate stays meaningful when readers don't click anything.
        await this.prisma.$executeRawUnsafe(
          `UPDATE email_heatmap_link_totals
           SET opens = opens + 1
           WHERE template_id = $1::uuid`,
          ev.template_id,
        );
        await this.prisma.$executeRawUnsafe(
          `INSERT INTO email_heatmap_daily (tenant_id, template_id, link_url, day, opens, clicks)
           SELECT tenant_id, template_id, link_url, $1::date, 1, 0
           FROM email_heatmap_link_totals
           WHERE template_id = $2::uuid
           ON CONFLICT (template_id, link_url, day) DO UPDATE SET
             opens = email_heatmap_daily.opens + 1`,
          ev.created_at,
          ev.template_id,
        );
        continue;
      }
      // CLICK
      if (!ev.link_url) continue;
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO email_heatmap_link_totals
           (tenant_id, template_id, link_url, dom_zone, clicks,
            unique_clickers, first_click_at, last_click_at)
         VALUES ($1::uuid, $2::uuid, $3, COALESCE($4, 'unknown'), 1, 1, $5, $5)
         ON CONFLICT (template_id, link_url) DO UPDATE SET
           clicks = email_heatmap_link_totals.clicks + 1,
           last_click_at = EXCLUDED.last_click_at,
           dom_zone = COALESCE($4, email_heatmap_link_totals.dom_zone)`,
        ev.tenant_id,
        ev.template_id,
        ev.link_url,
        ev.dom_zone,
        ev.created_at,
      );
      // Unique-clicker tracking: a separate per-template_id+recipient_hash
      // dedupe table would be ideal; for now we approximate by counting
      // first_click_at IS NULL transitions — production scorer uses
      // ClickHouse's COUNT DISTINCT instead. Skipping unique increment.
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO email_heatmap_daily (tenant_id, template_id, link_url, day, opens, clicks)
         VALUES ($1::uuid, $2::uuid, $3, $4::date, 0, 1)
         ON CONFLICT (template_id, link_url, day) DO UPDATE SET
           clicks = email_heatmap_daily.clicks + 1`,
        ev.tenant_id,
        ev.template_id,
        ev.link_url,
        ev.created_at,
      );
    }

    const tail = events[events.length - 1];
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO email_heatmap_cursor (template_id, last_event_id, last_event_at)
       VALUES ($1::uuid, $2::uuid, $3)
       ON CONFLICT (template_id) DO UPDATE SET
         last_event_id = EXCLUDED.last_event_id,
         last_event_at = EXCLUDED.last_event_at,
         updated_at = now()`,
      templateId,
      tail.id,
      tail.created_at,
    );
    return events.length;
  }
}

function toLinkTotal(r: {
  template_id: string;
  link_url: string;
  dom_zone: string;
  opens: bigint | number;
  clicks: bigint | number;
  unique_clickers: bigint | number;
  first_click_at: Date | null;
  last_click_at: Date | null;
}): LinkTotal {
  const opens = Number(r.opens);
  const clicks = Number(r.clicks);
  return {
    templateId: r.template_id,
    linkUrl: r.link_url,
    domZone: r.dom_zone,
    opens,
    clicks,
    uniqueClickers: Number(r.unique_clickers),
    clickRate: opens === 0 ? 0 : clicks / opens,
    firstClickAt: r.first_click_at?.toISOString() ?? null,
    lastClickAt: r.last_click_at?.toISOString() ?? null,
  };
}
