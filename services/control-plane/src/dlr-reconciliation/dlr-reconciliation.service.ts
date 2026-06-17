// DLR reconciliation — chase missing delivery receipts.
//
// Dispatchers register an *expectation* when they send: "we expect a
// final DLR for provider message X by time Y". The inbound webhook
// handler resolves it normally. If nothing arrives by `expected_by`,
// this worker steps in and polls the provider's GET status endpoint.
// Eventually it gives up and marks the message UNKNOWN so deliverability
// dashboards stop showing it as in-flight.
//
// The poll is exponential-backoff (1m → 5m → 15m → 1h → 6h, then give
// up) so we don't hammer providers during their own outages. We also
// short-circuit when a provider's `provider_health` row says it's
// currently DOWN — pointless to keep polling a known-broken endpoint.
//
// On every reconciliation we update the `messages` table's final_status
// so the dashboard + analytics stay coherent with what actually happened.

import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { PrismaService } from '../common/prisma.service.js';
import { WorkflowRunsService } from '../workflows/runs/runs.service.js';

export type Channel = 'SMS' | 'EMAIL' | 'WHATSAPP' | 'VOICE';
export type DlrState = 'WAITING' | 'RECONCILED' | 'GAVE_UP';
export type ResolutionMode = 'WEBHOOK' | 'POLLED' | 'TIMEOUT';

export interface DlrExpectation {
  id: string;
  tenantId: string;
  messageId: string;
  channel: Channel;
  provider: string;
  providerMessageId: string;
  expectedBy: string;
  state: DlrState;
  finalStatus: string | null;
  resolutionMode: ResolutionMode | null;
  pollAttempts: number;
  lastPolledAt: string | null;
  createdAt: string;
  reconciledAt: string | null;
}

const TIMEOUT_BY_CHANNEL: Record<Channel, number> = {
  SMS: 60 * 60 * 1000,
  WHATSAPP: 60 * 60 * 1000,
  VOICE: 30 * 60 * 1000,
  EMAIL: 24 * 60 * 60 * 1000,
};

// Exponential backoff: poll attempts → minimum gap before next poll.
// After the last entry, we give up.
const BACKOFF_MS = [1, 5, 15, 60, 360].map((m) => m * 60 * 1000);

@Injectable()
export class DlrReconciliationService {
  private readonly log = new Logger(DlrReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly workflowRuns: WorkflowRunsService,
  ) {}

  // ---------- Dispatchers register expectations --------------------------

  async expect(input: {
    tenantId: string;
    messageId: string;
    channel: Channel;
    provider: string;
    providerMessageId: string;
  }): Promise<void> {
    const expectedBy = new Date(Date.now() + TIMEOUT_BY_CHANNEL[input.channel]);
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO dlr_expectations
         (tenant_id, message_id, channel, provider, provider_message_id, expected_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
       ON CONFLICT (provider, provider_message_id) DO NOTHING`,
      input.tenantId,
      input.messageId,
      input.channel,
      input.provider,
      input.providerMessageId,
      expectedBy,
    );
  }

  // ---------- Inbound webhooks resolve the expectation -------------------

  async resolveFromWebhook(input: {
    provider: string;
    providerMessageId: string;
    finalStatus: string;
  }): Promise<{ resolved: boolean }> {
    const result = await this.prisma.$executeRawUnsafe(
      `UPDATE dlr_expectations
       SET state = 'RECONCILED',
           final_status = $3,
           resolution_mode = 'WEBHOOK',
           reconciled_at = now()
       WHERE provider = $1
         AND provider_message_id = $2
         AND state = 'WAITING'`,
      input.provider,
      input.providerMessageId,
      input.finalStatus,
    );
    return { resolved: result > 0 };
  }

  // ---------- Worker tick -------------------------------------------------

  async tick(): Promise<{ checked: number; polled: number; gaveUp: number }> {
    type DueRow = {
      id: string;
      tenant_id: string;
      message_id: string;
      channel: Channel;
      provider: string;
      provider_message_id: string;
      expected_by: Date;
      poll_attempts: number;
      last_polled_at: Date | null;
    };

    // Pull expectations whose deadline has passed; cap to keep the tick
    // bounded. `FOR UPDATE SKIP LOCKED` so multiple worker replicas don't
    // step on each other.
    const due = await this.prisma.$queryRawUnsafe<DueRow[]>(
      `SELECT id, tenant_id, message_id, channel, provider, provider_message_id,
              expected_by, poll_attempts, last_polled_at
       FROM dlr_expectations
       WHERE state = 'WAITING' AND expected_by <= now()
       ORDER BY expected_by ASC
       LIMIT 500
       FOR UPDATE SKIP LOCKED`,
    );

    let polled = 0;
    let gaveUp = 0;
    const now = Date.now();

    for (const row of due) {
      // Backoff: skip if it's not time for the next attempt yet.
      const nextAttemptIdx = row.poll_attempts;
      if (row.last_polled_at && nextAttemptIdx < BACKOFF_MS.length) {
        const earliestNext = row.last_polled_at.getTime() + BACKOFF_MS[nextAttemptIdx];
        if (earliestNext > now) continue;
      }

      // Give-up condition: ran out of backoff slots.
      if (nextAttemptIdx >= BACKOFF_MS.length) {
        await this.giveUp(row.id, row.message_id, row.tenant_id);
        gaveUp++;
        continue;
      }

      // Skip if the provider is currently known-down — pointless poll.
      const providerHealthy = await this.isProviderHealthy(row.provider);
      if (!providerHealthy) {
        // Don't bump the attempt counter; we just deferred.
        continue;
      }

      const polledStatus = await this.pollProvider(row.provider, row.provider_message_id);
      polled++;

      await this.prisma.$executeRawUnsafe(
        `UPDATE dlr_expectations
         SET poll_attempts = poll_attempts + 1,
             last_polled_at = now()
         WHERE id = $1::uuid`,
        row.id,
      );

      if (polledStatus && polledStatus !== 'UNKNOWN') {
        await this.prisma.$executeRawUnsafe(
          `UPDATE dlr_expectations
           SET state = 'RECONCILED',
               final_status = $2,
               resolution_mode = 'POLLED',
               reconciled_at = now()
           WHERE id = $1::uuid`,
          row.id,
          polledStatus,
        );
        await this.updateMessageStatus(row.message_id, polledStatus, row.tenant_id);
      }
    }

    return { checked: due.length, polled, gaveUp };
  }

  // ---------- Read --------------------------------------------------------

  async stuckExpectations(tenantId: string, limit = 100): Promise<DlrExpectation[]> {
    const rows = await this.prisma.$queryRawUnsafe<RawExpectation[]>(
      `SELECT * FROM dlr_expectations
       WHERE tenant_id = $1::uuid AND state = 'WAITING' AND expected_by <= now()
       ORDER BY expected_by ASC
       LIMIT $2`,
      tenantId,
      limit,
    );
    return rows.map(toExpectation);
  }

  async tenantSummary(tenantId: string): Promise<{
    waiting: number;
    reconciledLast24h: number;
    gaveUpLast24h: number;
    polledResolutionsLast24h: number;
  }> {
    type Row = {
      state: DlrState;
      resolution_mode: ResolutionMode | null;
      count: bigint;
    };
    const rows = await this.prisma.$queryRawUnsafe<Row[]>(
      `SELECT state, resolution_mode, COUNT(*)::bigint AS count
       FROM dlr_expectations
       WHERE tenant_id = $1::uuid
         AND (state = 'WAITING'
              OR reconciled_at >= now() - INTERVAL '24 hours')
       GROUP BY state, resolution_mode`,
      tenantId,
    );
    let waiting = 0;
    let reconciledLast24h = 0;
    let gaveUpLast24h = 0;
    let polledResolutionsLast24h = 0;
    for (const r of rows) {
      const n = Number(r.count);
      if (r.state === 'WAITING') waiting += n;
      if (r.state === 'RECONCILED') {
        reconciledLast24h += n;
        if (r.resolution_mode === 'POLLED') polledResolutionsLast24h += n;
      }
      if (r.state === 'GAVE_UP') gaveUpLast24h += n;
    }
    return { waiting, reconciledLast24h, gaveUpLast24h, polledResolutionsLast24h };
  }

  // ---------- Internals --------------------------------------------------

  private async isProviderHealthy(provider: string): Promise<boolean> {
    // Provider health is tracked by the provider-health module; we read
    // it via raw SQL to avoid a circular import. Default to healthy if
    // we have no record so a missing entry doesn't block reconciliation.
    type Row = { status: string };
    const rows = await this.prisma
      .$queryRawUnsafe<Row[]>(
        `SELECT status FROM provider_health WHERE provider = $1 LIMIT 1`,
        provider,
      )
      .catch(() => [] as Row[]);
    if (rows.length === 0) return true;
    return rows[0].status !== 'DOWN';
  }

  private async pollProvider(_provider: string, _providerMessageId: string): Promise<string | null> {
    // Production calls into each provider's REST status endpoint. The
    // adapter registry lives in services/dispatcher-*; the worker
    // executable that runs `tick()` injects an HTTP-backed resolver
    // here. For this control-plane stub we return UNKNOWN so the
    // backoff progresses normally.
    return 'UNKNOWN';
  }

  private async giveUp(expectationId: string, messageId: string, tenantId: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE dlr_expectations
       SET state = 'GAVE_UP',
           resolution_mode = 'TIMEOUT',
           final_status = 'UNKNOWN',
           reconciled_at = now()
       WHERE id = $1::uuid`,
      expectationId,
    );
    await this.updateMessageStatus(messageId, 'UNKNOWN', tenantId);
  }

  private async updateMessageStatus(messageId: string, status: string, tenantId: string): Promise<void> {
    // Update the messages row. Best-effort: a missing row (hard-deleted via
    // DSR) is fine to skip; we still fire the workflow event below so
    // any agent waiting on delivery status gets notified.
    type MsgRow = { project_id: string; channel: string; to_identifier: string | null };
    const rows = await this.prisma
      .$queryRawUnsafe<MsgRow[]>(
        `UPDATE messages SET status = $2, updated_at = now()
         WHERE id = $1::uuid
         RETURNING project_id, channel, to_identifier`,
        messageId,
        status,
      )
      .catch(() => [] as MsgRow[]);

    const msg = rows[0];
    if (!msg) return;

    // Fan-out to published workflows listening on delivery-status events.
    // `message.delivered` / `message.failed` / `message.delivery_unknown`
    // mirror the event kinds used by the inbound-observer and bounce-handler
    // so trigger DSLs are consistent across event sources.
    const eventKind =
      status === 'DELIVERED' ? 'message.delivered'
      : status === 'FAILED' || status === 'UNDELIVERABLE' ? 'message.failed'
      : 'message.delivery_unknown';

    void this.workflowRuns
      .fireForEvent({
        tenantId,
        projectId: msg.project_id,
        eventKind,
        payload: {
          messageId,
          channel: msg.channel,
          status,
          toIdentifier: msg.to_identifier ?? undefined,
        },
      })
      .catch((err: unknown) =>
        this.log.warn(`fireForEvent(${eventKind}) failed for message ${messageId}: ${(err as Error)?.message ?? err}`),
      );
  }
}

interface RawExpectation {
  id: string;
  tenant_id: string;
  message_id: string;
  channel: Channel;
  provider: string;
  provider_message_id: string;
  expected_by: Date;
  state: DlrState;
  final_status: string | null;
  resolution_mode: ResolutionMode | null;
  poll_attempts: number;
  last_polled_at: Date | null;
  created_at: Date;
  reconciled_at: Date | null;
}

function toExpectation(r: RawExpectation): DlrExpectation {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    messageId: r.message_id,
    channel: r.channel,
    provider: r.provider,
    providerMessageId: r.provider_message_id,
    expectedBy: r.expected_by.toISOString(),
    state: r.state,
    finalStatus: r.final_status,
    resolutionMode: r.resolution_mode,
    pollAttempts: r.poll_attempts,
    lastPolledAt: r.last_polled_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    reconciledAt: r.reconciled_at?.toISOString() ?? null,
  };
}

// Unused, kept to silence import linter if the controller drops `crypto`.
void crypto;
