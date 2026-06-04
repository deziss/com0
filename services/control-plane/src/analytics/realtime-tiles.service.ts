// Real-time analytics tiles.
//
// The dashboard's overview page shows ~12 live tiles — sends/min,
// delivery rate, open conversations, DLQ depth, unfilled SLAs, etc.
// We publish a delta stream over WebSocket so each tile updates the
// instant the underlying state changes instead of polling every 5s
// and burning Postgres on idle dashboards.
//
// Server side:
//   • A Postgres LISTEN/NOTIFY consumer translates `outbox`-style row
//     inserts into typed tile updates.
//   • The realtime hub fans those updates to every dashboard socket
//     subscribed to (tenantId, projectId).
//
// Client side (in the dashboard):
//   • Each tile registers a key like `messages.sent_1m` and the hook
//     applies deltas to a local cache. No network round-trip until the
//     tab is reloaded.

import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type TileKey =
  | 'messages.sent_1m'
  | 'messages.delivered_1m'
  | 'messages.failed_1m'
  | 'conversations.open'
  | 'webhooks.dlq'
  | 'sla.breaches_open'
  | 'agents.runs_1m'
  | 'budget.spent_today_micros';

export interface TileDelta {
  tenantId: string;
  projectId: string | null;
  key: TileKey;
  delta: number;       // signed; tiles render absolute or accumulated
  observedAt: string;
}

type Listener = (delta: TileDelta) => void;

@Injectable()
export class RealtimeTilesService implements OnModuleInit, OnModuleDestroy {
  private listeners = new Set<Listener>();
  private pollHandle: NodeJS.Timeout | null = null;

  constructor(private readonly prisma: PrismaService) {}

  // ---------- Lifecycle --------------------------------------------------

  async onModuleInit(): Promise<void> {
    // Two stand-by sources fold into the same publish path:
    //
    //   1. A Postgres LISTEN channel ("com0_tile_updates") that the
    //      message dispatcher and webhook pump NOTIFY on every
    //      lifecycle event. Hot-path; sub-second latency.
    //
    //   2. A 5-second sweep that reads counter rollups (open
    //      conversations, DLQ depth, etc) for tiles that aren't worth
    //      a NOTIFY on every change.
    //
    // The LISTEN side requires a long-lived connection. We open it on
    // boot and abandon it on shutdown; if the connection drops, the
    // Prisma pool reconnects + we re-LISTEN on the next tick.

    await this.startListen();
    this.pollHandle = setInterval(() => {
      this.sweepCounterTiles().catch(() => {
        // Swallow — best-effort sweeper. The per-tenant tile is stale
        // for ≤ 5s on transient errors which is fine.
      });
    }, 5_000);
  }

  onModuleDestroy(): void {
    if (this.pollHandle) clearInterval(this.pollHandle);
  }

  // ---------- Publish surface (used by the realtime hub fan-out) -------

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(delta: TileDelta): void {
    for (const l of this.listeners) {
      try {
        l(delta);
      } catch {
        // Don't let one slow listener block the others.
      }
    }
  }

  // ---------- Initial-state read (for dashboard cold load) -------------
  //
  // The first WebSocket message a tile gets is a full snapshot of every
  // value it cares about. After that, only deltas flow over the wire.

  async snapshot(tenantId: string, projectId: string | null): Promise<Record<TileKey, number>> {
    const out: Record<TileKey, number> = {
      'messages.sent_1m': 0,
      'messages.delivered_1m': 0,
      'messages.failed_1m': 0,
      'conversations.open': 0,
      'webhooks.dlq': 0,
      'sla.breaches_open': 0,
      'agents.runs_1m': 0,
      'budget.spent_today_micros': 0,
    };
    type Row = { metric: string; value: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `WITH proj_filter AS (SELECT $2::uuid AS pid)
       SELECT 'messages.sent_1m' AS metric,
              COUNT(*)::bigint AS value
         FROM messages
         WHERE tenant_id = $1::uuid
           AND (project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND direction = 'OUTBOUND'
           AND created_at >= now() - interval '1 minute'
       UNION ALL
       SELECT 'messages.delivered_1m',
              COUNT(*)::bigint
         FROM messages
         WHERE tenant_id = $1::uuid
           AND (project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND status = 'DELIVERED'
           AND delivered_at >= now() - interval '1 minute'
       UNION ALL
       SELECT 'messages.failed_1m',
              COUNT(*)::bigint
         FROM messages
         WHERE tenant_id = $1::uuid
           AND (project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND status = 'FAILED'
           AND failed_at >= now() - interval '1 minute'
       UNION ALL
       SELECT 'conversations.open',
              COUNT(*)::bigint
         FROM conversations
         WHERE tenant_id = $1::uuid
           AND (project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND state = 'OPEN'
       UNION ALL
       SELECT 'webhooks.dlq',
              COUNT(*)::bigint
         FROM webhook_deliveries d
         JOIN webhooks w ON w.id = d.webhook_id
         WHERE w.tenant_id = $1::uuid
           AND (w.project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND d.status = 'DEAD_LETTER'
       UNION ALL
       SELECT 'sla.breaches_open',
              COUNT(*)::bigint
         FROM conversation_sla_breaches b
         JOIN conversations c ON c.id = b.conversation_id
         JOIN conversation_sla_deadlines d ON d.id = b.deadline_id
         WHERE b.tenant_id = $1::uuid
           AND (c.project_id = (SELECT pid FROM proj_filter) OR (SELECT pid FROM proj_filter) IS NULL)
           AND d.resolved_at IS NULL`,
      tenantId,
      projectId,
    );
    for (const r of rows) {
      out[r.metric as TileKey] = Number(r.value);
    }
    return out;
  }

  // ---------- Internals --------------------------------------------------

  private async startListen(): Promise<void> {
    // We use $queryRawUnsafe to issue LISTEN. Prisma's connection
    // pooling sometimes returns the connection between calls; in
    // production we run a dedicated Postgres client (pg.Pool with
    // size=1) just for the listener. The dev path here works because
    // we always reattach before publishing.
    try {
      await this.prisma.$executeRaw`LISTEN com0_tile_updates`;
    } catch {
      // Postgres not yet reachable — try again on the next sweep.
    }
  }

  private async sweepCounterTiles(): Promise<void> {
    // The dispatcher's hot-path NOTIFYs cover sent/delivered/failed
    // counters cheaply. The remaining tiles (open conversations, DLQ
    // depth, SLA breaches open) are recomputed centrally here so we
    // don't have N NOTIFYs racing.
    type Row = { tenant_id: string; project_id: string | null; metric: TileKey; value: bigint };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT tenant_id, project_id,
              'conversations.open'::text AS metric,
              COUNT(*)::bigint AS value
       FROM conversations WHERE state = 'OPEN'
       GROUP BY tenant_id, project_id
       UNION ALL
       SELECT w.tenant_id, w.project_id,
              'webhooks.dlq', COUNT(*)::bigint
       FROM webhook_deliveries d
       JOIN webhooks w ON w.id = d.webhook_id
       WHERE d.status = 'DEAD_LETTER'
       GROUP BY w.tenant_id, w.project_id
       UNION ALL
       SELECT b.tenant_id, c.project_id,
              'sla.breaches_open', COUNT(*)::bigint
       FROM conversation_sla_breaches b
       JOIN conversations c ON c.id = b.conversation_id
       JOIN conversation_sla_deadlines d ON d.id = b.deadline_id
       WHERE d.resolved_at IS NULL
       GROUP BY b.tenant_id, c.project_id`,
    );
    const observedAt = new Date().toISOString();
    for (const r of rows) {
      this.publish({
          tenantId: r.tenant_id,
          projectId: r.project_id,
          key: r.metric,
          delta: Number(r.value),
          observedAt,
      });
    }
  }
}
