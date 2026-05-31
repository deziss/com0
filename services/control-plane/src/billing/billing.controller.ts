// Billing endpoints — surface enough for the dashboard to show plans,
// current usage, and let admins upgrade.
//
// The actual provider (Stripe / Razorpay) integration lives one layer down
// in BillingService.subscribe; this controller just covers reads + the
// upgrade trigger. Webhook ingest from providers is its own controller.

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsNumber } from 'class-validator';
import type { Request } from 'express';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';
import {
  PromoCodesService,
  type PromoCode,
  type RedeemResult,
} from '../promo-codes/promo-codes.service.js';

class SubscribeDto {
  @IsString() planSlug!: string;
  @IsOptional() @IsString() couponCode?: string;
}

class IssueCreditDto {
  @IsNumber() amountMicrosUsd!: number;
  @IsString() reason!: string;
  @IsOptional() @IsString() referenceId?: string;
}

class RefundDto {
  @IsString() invoiceId!: string;
  @IsNumber() amountMicrosUsd!: number;
  @IsString() reason!: string;
}

class ProrateDto {
  @IsString() targetPlanSlug!: string;
}

@ApiTags('billing')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/billing')
export class BillingController {
  private readonly log = new Logger(BillingController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly promoCodes: PromoCodesService,
  ) {}

  @Get('plans')
  listPlans() {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM plans WHERE active = true ORDER BY price_micros_usd ASC`,
    );
  }

  @Get('subscription')
  async subscription(@Param('tenantId') tenantId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `SELECT s.*, to_jsonb(p) AS plan
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1::uuid AND s.status IN ('TRIALING','ACTIVE','PAST_DUE')
       ORDER BY s.created_at DESC
       LIMIT 1`,
      tenantId,
    );
    return rows[0] ?? null;
  }

  @Get('usage')
  async usage(
    @Param('tenantId') tenantId: string,
    @Query('window') window: 'day' | 'month' = 'month',
  ) {
    const since = new Date(
      Date.now() - (window === 'day' ? 24 : 24 * 30) * 60 * 60 * 1000,
    );
    // Group by metric for the dashboard summary. Channel + provider rollups
    // happen in ClickHouse for full analytics; here we just want totals.
    const rows = await this.prisma.$queryRawUnsafe<
      Array<{ metric: string; quantity: bigint; charged: bigint | null }>
    >(
      `SELECT metric::text, SUM(quantity)::bigint AS quantity,
              SUM(charged_micros_usd)::bigint  AS charged
       FROM   usage_records
       WHERE  tenant_id = $1 AND occurred_at >= $2
       GROUP  BY metric
       ORDER  BY metric`,
      tenantId,
      since,
    );
    return rows.map((r) => ({
      metric: r.metric,
      quantity: Number(r.quantity ?? 0),
      chargedUsd: r.charged != null ? Number(r.charged) / 1_000_000 : 0,
    }));
  }

  @Get('invoices')
  invoices(@Param('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM invoices WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 50`,
      tenantId,
    );
  }

  @Post('subscribe')
  @Audit('subscription.create', { resourceType: 'Subscription' })
  @ApiOperation({
    summary:
      'Create a subscription against a plan. The actual checkout flow ' +
      'redirects to Stripe / Razorpay; this endpoint pre-creates the row ' +
      'and returns a checkout URL.',
  })
  async subscribe(
    @Param('tenantId') tenantId: string,
    @Body() dto: SubscribeDto,
    @Req() req: Request,
  ) {
    const planRows = await this.prisma.$queryRawUnsafe<{ id: string; active: boolean }[]>(
      `SELECT id, active FROM plans WHERE slug = $1 LIMIT 1`,
      dto.planSlug,
    );
    const plan = planRows[0];
    if (!plan || !plan.active) throw new BadRequestException('plan not found');

    // If a coupon was supplied, look it up *before* we create the
    // subscription so an unknown code fails fast and the customer doesn't
    // end up with a sub but no discount. The atomic redeem (cap-check in
    // WHERE) still runs after sub creation to take the slot.
    let promoPreview: PromoCode | null = null;
    if (dto.couponCode) {
      promoPreview = await this.promoCodes.findByCode(dto.couponCode);
      if (!promoPreview || promoPreview.state !== 'ACTIVE') {
        throw new BadRequestException('coupon code is not redeemable');
      }
    }

    // For the scaffold we mark the subscription ACTIVE immediately. In
    // production Stripe Checkout returns a session URL; we redirect, then
    // a webhook flips status to ACTIVE on payment confirmation.
    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    const subRows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `WITH inserted AS (
         INSERT INTO subscriptions
           (tenant_id, plan_id, status, provider, current_period_start, current_period_end)
         VALUES ($1::uuid, $2::uuid, 'ACTIVE', 'STRIPE', $3::timestamptz, $4::timestamptz)
         RETURNING *
       )
       SELECT i.*, to_jsonb(p) AS plan
       FROM inserted i JOIN plans p ON p.id = i.plan_id`,
      tenantId, plan.id, now, periodEnd,
    );
    const subscription = subRows[0] as { id: string } & Record<string, unknown>;

    // Atomic redeem + apply the descriptor. Failures here are loud — the
    // customer typed a code expecting the discount, so we'd rather throw
    // and let them retry than silently move on.
    let promoApplied: RedeemResult | null = null;
    let promoEffect: Record<string, unknown> | null = null;
    if (dto.couponCode) {
      const userId = (req.user as { id: string } | undefined)?.id ?? null;
      promoApplied = await this.promoCodes.redeem({
        code: dto.couponCode,
        tenantId,
        redeemedBy: userId ?? tenantId,
        metadata: { subscriptionId: subscription.id, planId: plan.id, planSlug: dto.planSlug },
      });
      promoEffect = await this.applyPromoEffect(tenantId, subscription.id, promoApplied);
    }

    return {
      subscription,
      checkoutUrl: null,
      promo: promoApplied
        ? { code: promoApplied.promo.code, kind: promoApplied.promo.kind, value: promoApplied.promo.value, effect: promoEffect }
        : null,
      note: 'Stripe Checkout integration is wired in production. Local dev marks ACTIVE immediately.',
    };
  }

  // Translate a redeemed promo into its concrete billing side-effect.
  // Kept on the controller (rather than promo-codes) because each tier
  // touches billing-side tables (credits, subscription period) that the
  // promo module shouldn't know about.
  private async applyPromoEffect(
    tenantId: string,
    subscriptionId: string,
    result: RedeemResult,
  ): Promise<Record<string, unknown>> {
    const { promo } = result;
    try {
      switch (promo.kind) {
        case 'TRIAL_EXTEND_DAYS': {
          const days = Math.max(1, Math.floor(promo.value));
          await this.prisma.$executeRawUnsafe(
            `UPDATE subscriptions
                SET current_period_end = current_period_end + ($2 || ' days')::interval,
                    updated_at = now()
              WHERE id = $1::uuid`,
            subscriptionId,
            days,
          );
          return { kind: 'TRIAL_EXTEND_DAYS', extendedByDays: days };
        }
        case 'CREDIT': {
          // value is in micros-USD; store the credit so the next invoice
          // run picks it up.
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO billing_credits
               (tenant_id, amount_micros_usd, reason, reference_id, issued_at, expires_at)
             VALUES ($1::uuid, $2, $3, $4, now(), now() + interval '1 year')`,
            tenantId,
            promo.value,
            `promo:${promo.code}`,
            result.redemption.id,
          );
          return { kind: 'CREDIT', amountMicrosUsd: promo.value };
        }
        case 'AMOUNT_OFF': {
          // Treat fixed amount-off as a one-time credit pinned to the
          // subscription; the invoice generator applies credits before
          // charging the card.
          await this.prisma.$executeRawUnsafe(
            `INSERT INTO billing_credits
               (tenant_id, amount_micros_usd, reason, reference_id, issued_at, expires_at)
             VALUES ($1::uuid, $2, $3, $4, now(), now() + interval '90 days')`,
            tenantId,
            promo.value,
            `promo:${promo.code}:amount_off`,
            result.redemption.id,
          );
          return { kind: 'AMOUNT_OFF', amountMicrosUsd: promo.value };
        }
        case 'PERCENT_OFF':
        case 'PLAN_LOCK':
          // PERCENT_OFF / PLAN_LOCK are interpreted by the invoice
          // generator (which reads promo_redemptions when computing the
          // next charge). Nothing to mutate here; record the effect for
          // the response.
          return { kind: promo.kind, value: promo.value, pendingInvoiceApply: true };
        default:
          return { kind: 'UNKNOWN' };
      }
    } catch (err) {
      // If the side-effect SQL fails, the redemption is already counted;
      // log so ops can issue a manual credit. Don't fail the subscribe
      // call — the customer has both the sub and a redemption row, the
      // discount can be reconciled out-of-band.
      this.log.warn(
        `promo effect apply failed for ${promo.code}/${subscriptionId}: ${(err as Error).message}`,
      );
      return { kind: promo.kind, error: 'apply_failed_logged_for_ops' };
    }
  }

  @Post('credits')
  @Audit('billing.credit.issue', { resourceType: 'Credit' })
  @ApiOperation({ summary: 'Issue a billing credit to a tenant.' })
  async issueCredit(@Param('tenantId') tenantId: string, @Body() dto: IssueCreditDto) {
    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `INSERT INTO billing_credits
         (tenant_id, amount_micros_usd, reason, reference_id, issued_at, expires_at)
       VALUES ($1::uuid, $2, $3, $4, now(), now() + interval '1 year')
       RETURNING *`,
      tenantId, dto.amountMicrosUsd, dto.reason, dto.referenceId ?? null,
    );
    return rows[0];
  }

  @Get('credits')
  listCredits(@Param('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM billing_credits WHERE tenant_id = $1::uuid ORDER BY issued_at DESC LIMIT 50`,
      tenantId,
    );
  }

  @Post('refunds')
  @Audit('billing.refund.request', { resourceType: 'Refund' })
  @ApiOperation({ summary: 'Request a refund on a paid invoice.' })
  async requestRefund(@Param('tenantId') tenantId: string, @Body() dto: RefundDto) {
    const invoiceRows = await this.prisma.$queryRawUnsafe<
      { id: string; status: string; total_micros: bigint; provider: string; provider_payment_id: string | null }[]
    >(
      `SELECT id, status, total_micros, provider, provider_payment_id
       FROM invoices WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
      dto.invoiceId, tenantId,
    );
    const invoice = invoiceRows[0];
    if (!invoice) throw new NotFoundException('invoice not found');
    if (invoice.status !== 'paid') throw new BadRequestException('can only refund paid invoices');

    const rows = await this.prisma.$queryRawUnsafe<Record<string, unknown>[]>(
      `INSERT INTO billing_refunds
         (invoice_id, tenant_id, amount_micros_usd, reason, status, requested_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, 'PENDING', now())
       RETURNING *`,
      dto.invoiceId, tenantId, dto.amountMicrosUsd, dto.reason,
    );
    return {
      refund: rows[0],
      note: 'Refund is queued for processing via the provider webhook worker.',
    };
  }

  @Get('refunds')
  listRefunds(@Param('tenantId') tenantId: string) {
    return this.prisma.$queryRawUnsafe(
      `SELECT r.*, i.number AS invoice_number
       FROM billing_refunds r
       JOIN invoices i ON i.id = r.invoice_id
       WHERE r.tenant_id = $1::uuid ORDER BY r.requested_at DESC LIMIT 50`,
      tenantId,
    );
  }

  @Post('prorate')
  @ApiOperation({ summary: 'Preview proration amount for a plan change.' })
  async previewProration(@Param('tenantId') tenantId: string, @Body() dto: ProrateDto) {
    const subRows = await this.prisma.$queryRawUnsafe<
      { plan_id: string; current_period_start: Date; current_period_end: Date;
        price_micros_usd: bigint; slug: string }[]
    >(
      `SELECT s.plan_id, s.current_period_start, s.current_period_end,
              p.price_micros_usd, p.slug
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = $1::uuid AND s.status IN ('TRIALING','ACTIVE')
       ORDER BY s.created_at DESC LIMIT 1`,
      tenantId,
    );
    if (!subRows[0]) throw new NotFoundException('no active subscription');
    const sub = subRows[0];

    const targetRows = await this.prisma.$queryRawUnsafe<
      { id: string; price_micros_usd: bigint; slug: string }[]
    >(
      `SELECT id, price_micros_usd, slug FROM plans WHERE slug = $1 AND active = true LIMIT 1`,
      dto.targetPlanSlug,
    );
    if (!targetRows[0]) throw new BadRequestException('target plan not found');
    const target = targetRows[0];

    const now = Date.now();
    const periodStart = sub.current_period_start.getTime();
    const periodEnd = sub.current_period_end.getTime();
    const daysInPeriod = (periodEnd - periodStart) / 86_400_000;
    const remainingDays = Math.max(0, (periodEnd - now) / 86_400_000);

    const currentPrice = Number(sub.price_micros_usd);
    const targetPrice = Number(target.price_micros_usd);
    const creditMicros = Math.round(currentPrice * (remainingDays / daysInPeriod));
    const chargeMicros = Math.round(targetPrice * (remainingDays / daysInPeriod));

    return {
      currentPlan: { slug: sub.slug, priceMicrosUsd: currentPrice },
      targetPlan: { slug: target.slug, priceMicrosUsd: targetPrice },
      remainingDays: Math.round(remainingDays),
      creditMicros,
      chargeMicros,
      netMicros: chargeMicros - creditMicros,
      currency: 'USD',
      preview: true,
    };
  }
}
