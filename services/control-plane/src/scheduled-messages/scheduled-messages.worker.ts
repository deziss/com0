import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ScheduledMessagesService } from './scheduled-messages.service.js';
import { MessageService } from '../messaging/message.service.js';

// Periodic dispatcher for scheduled / recurring messages.
//
// ScheduledMessagesService.claimDue() returns SCHEDULED rows whose
// send_at is in the past, atomically flipping them to SENDING with
// FOR UPDATE SKIP LOCKED. This worker drives the poll, calls
// MessageService.enqueue for each due row, and stamps SENT (recurring
// rows get re-scheduled to next_send_at) or FAILED via markSent /
// markFailed.
//
// Cadence: 30 s default — tight enough that send_at fires within a
// minute even on a slow tick.
//
// Multi-replica safe (SKIP LOCKED on claim).
//
// Opt out with COM0_SCHEDULED_MESSAGES_WORKER_DISABLED=true.

const DEFAULT_INTERVAL_MS = 30_000;

@Injectable()
export class ScheduledMessagesWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(ScheduledMessagesWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly scheduled: ScheduledMessagesService,
    private readonly messages: MessageService,
  ) {}

  onModuleInit() {
    if (process.env.COM0_SCHEDULED_MESSAGES_WORKER_DISABLED === 'true') {
      this.log.log('scheduled-messages worker disabled via env');
      return;
    }
    const intervalMs = this.resolveInterval();
    this.log.log(`scheduled-messages worker starting (interval=${intervalMs}ms)`);
    this.timer = setInterval(() => void this.tick(), intervalMs);
    setTimeout(() => void this.tick(), 10_000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.scheduled.claimDue(200);
      if (due.length === 0) {
        this.running = false;
        return;
      }
      let sent = 0;
      let failed = 0;
      for (const row of due) {
        try {
          const msg = await this.messages.enqueue({
            tenantId: row.tenant_id,
            projectId: row.project_id,
            channel: row.channel,
            to: row.to_address,
            contactId: row.contact_id ?? undefined,
            templateId: row.template_id ?? undefined,
            templateVariables: row.payload_json ?? {},
            idempotencyKey: row.idempotency_key ?? undefined,
            metadata: { scheduledMessageId: row.id },
          });
          await this.scheduled.markSent(row.id, msg.id).catch(() => undefined);
          sent++;
        } catch (err) {
          await this.scheduled
            .markFailed(row.id, (err as Error).message ?? 'unknown')
            .catch(() => undefined);
          failed++;
        }
      }
      this.log.log(`scheduled-messages tick: drained=${due.length} sent=${sent} failed=${failed}`);
    } catch (err) {
      this.log.warn(`scheduled-messages tick failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  private resolveInterval(): number {
    const raw = process.env.COM0_SCHEDULED_MESSAGES_WORKER_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 5_000) return DEFAULT_INTERVAL_MS;
    return n;
  }
}
