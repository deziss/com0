// Stripe webhook ingest.
//
// Stripe POSTs every billing-relevant event here. We verify the signature,
// then translate the event into our domain (Subscription / Invoice rows)
// and emit a Kafka event for downstream consumers (dashboard live updates,
// customer-facing webhooks, dunning workflows).
//
// Verification requires the *raw* request body. We mount this controller on
// a path Express's body parser leaves alone (`/v1/billing/stripe/webhook`)
// and re-read the raw bytes via the @RawBody() helper.
//
// We DON'T use the typed Stripe SDK on the request side. The stripe-node
// package's `constructEvent` does the HMAC + parses to its typed shape, but
// pulling that into the control-plane runtime adds 2MB. We do the HMAC by
// hand and treat the body as `unknown` for routing — only the shapes we
// pattern-match on matter.

import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { PrismaService } from '../common/prisma.service.js';

interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

@ApiTags('billing-webhook')
@Controller('billing/stripe')
export class StripeWebhookController {
  private readonly log = new Logger(StripeWebhookController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: ConfigService,
  ) {}

  @Post('webhook')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Stripe webhook ingress. Verifies the X-Stripe-Signature header, ' +
      'translates the event into our Subscription / Invoice rows.',
  })
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') sigHeader: string,
  ): Promise<void> {
    const secret = this.cfg.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!secret) {
      // Hard failure — running in prod without webhook verification is
      // worse than the request 500'ing. Local dev sets the env var to a
      // dummy value that matches the local Stripe CLI's secret.
      throw new BadRequestException('STRIPE_WEBHOOK_SECRET not configured');
    }
    const raw = req.rawBody;
    if (!raw) throw new BadRequestException('raw body unavailable');

    if (!verifyStripeSig(sigHeader, raw, secret)) {
      this.log.warn('stripe webhook: bad signature');
      throw new BadRequestException('signature mismatch');
    }

    let event: StripeEvent;
    try {
      event = JSON.parse(raw.toString('utf8')) as StripeEvent;
    } catch {
      throw new BadRequestException('invalid JSON');
    }

    this.log.log(`stripe ${event.type} (${event.id})`);

    // Idempotency: every event carries a stable id. We persist the fact we
    // saw it before dispatching so a retry doesn't duplicate side effects.
    const seen = await this.prisma.$executeRawUnsafe(
      `INSERT INTO outbox_records (aggregate, aggregate_id, topic, payload_json, status, published_at)
       VALUES ('stripe.event', $1, 'com0.events.billing.v1', $2::jsonb, 'PUBLISHED', NOW())
       ON CONFLICT DO NOTHING`,
      event.id,
      JSON.stringify(event),
    );
    if (seen === 0) {
      // Already processed — ack and move on.
      return;
    }

    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await this.handleSubscriptionUpdate(event.data.object);
        break;
      case 'customer.subscription.deleted':
        await this.handleSubscriptionCancel(event.data.object);
        break;
      case 'invoice.paid':
        await this.handleInvoicePaid(event.data.object);
        break;
      case 'invoice.payment_failed':
        await this.handleInvoicePaymentFailed(event.data.object);
        break;
      default:
        // Unknown event types are normal — we only handle the ones we care
        // about. Keep the row in outbox_records for audit + replay.
        this.log.debug(`stripe: ignoring event type ${event.type}`);
    }
  }

  private async handleSubscriptionUpdate(obj: Record<string, unknown>) {
    const stripeSubID = String(obj.id ?? '');
    const stripeCustomer = obj.customer as string | undefined;
    const status = mapSubscriptionStatus(String(obj.status ?? ''));
    const periodStart = new Date(Number(obj.current_period_start ?? 0) * 1000);
    const periodEnd = new Date(Number(obj.current_period_end ?? 0) * 1000);
    const cancelAt =
      typeof obj.cancel_at === 'number' ? new Date(obj.cancel_at * 1000) : null;

    await this.prisma.$executeRawUnsafe(
      `UPDATE subscriptions
       SET status = $2,
           stripe_customer_id = COALESCE($3, stripe_customer_id),
           current_period_start = $4::timestamptz,
           current_period_end = $5::timestamptz,
           cancel_at = $6,
           updated_at = now()
       WHERE stripe_subscription_id = $1`,
      stripeSubID, status, stripeCustomer ?? null,
      periodStart, periodEnd, cancelAt,
    );
  }

  private async handleSubscriptionCancel(obj: Record<string, unknown>) {
    const stripeSubID = String(obj.id ?? '');
    await this.prisma.$executeRawUnsafe(
      `UPDATE subscriptions
       SET status = 'CANCELLED', cancelled_at = now(), updated_at = now()
       WHERE stripe_subscription_id = $1`,
      stripeSubID,
    );
  }

  private async handleInvoicePaid(obj: Record<string, unknown>) {
    const stripeInvoiceID = String(obj.id ?? '');
    const paidAt =
      typeof obj.status_transitions === 'object' && obj.status_transitions !== null
        ? extractPaidAt(obj.status_transitions as Record<string, unknown>)
        : new Date();
    await this.prisma.$executeRawUnsafe(
      `UPDATE invoices SET status = 'PAID', paid_at = $2::timestamptz, updated_at = now()
       WHERE stripe_invoice_id = $1`,
      stripeInvoiceID, paidAt,
    );
  }

  private async handleInvoicePaymentFailed(obj: Record<string, unknown>) {
    const stripeInvoiceID = String(obj.id ?? '');
    await this.prisma.$executeRawUnsafe(
      `UPDATE invoices SET status = 'OPEN', updated_at = now()
       WHERE stripe_invoice_id = $1`,
      stripeInvoiceID,
    );
    // Subscription transitions to PAST_DUE, which the next
    // customer.subscription.updated event will set.
  }
}

function verifyStripeSig(header: string, body: Buffer, secret: string): boolean {
  if (!header) return false;
  const parts: Record<string, string[]> = {};
  for (const kv of header.split(',')) {
    const [k, v] = kv.split('=');
    if (!k || v === undefined) continue;
    (parts[k.trim()] ??= []).push(v.trim());
  }
  const ts = parts.t?.[0];
  const sigs = parts.v1 ?? [];
  if (!ts || sigs.length === 0) return false;
  // Stripe treats anything older than 5 minutes as a replay.
  const tsMs = Number(ts) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > 5 * 60_000) return false;
  const signed = `${ts}.${body.toString('utf8')}`;
  const expected = createHmac('sha256', secret).update(signed).digest('hex');
  const a = Buffer.from(expected, 'hex');
  return sigs.some((s) => {
    const b = Buffer.from(s, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

function mapSubscriptionStatus(stripeStatus: string): 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'CANCELLED' | 'EXPIRED' {
  switch (stripeStatus) {
    case 'trialing':
      return 'TRIALING';
    case 'active':
      return 'ACTIVE';
    case 'past_due':
    case 'unpaid':
      return 'PAST_DUE';
    case 'canceled':
      return 'CANCELLED';
    case 'incomplete_expired':
    case 'incomplete':
      return 'EXPIRED';
  }
  return 'ACTIVE';
}

function extractPaidAt(transitions: Record<string, unknown>): Date {
  const v = transitions.paid_at;
  if (typeof v === 'number') return new Date(v * 1000);
  return new Date();
}
