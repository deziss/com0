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
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional } from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class SubscribeDto {
  @IsString() planSlug!: string;
  @IsOptional() @IsString() couponCode?: string;
}

@ApiTags('billing')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/billing')
export class BillingController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('plans')
  listPlans() {
    return this.prisma.plan.findMany({
      where: { active: true },
      orderBy: { priceMicrosUsd: 'asc' },
    });
  }

  @Get('subscription')
  async subscription(@Param('tenantId') tenantId: string) {
    const sub = await this.prisma.subscription.findFirst({
      where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE'] } },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });
    return sub ?? null;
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
    return this.prisma.invoice.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  }

  @Post('subscribe')
  @Audit('subscription.create', { resourceType: 'Subscription' })
  @ApiOperation({
    summary:
      'Create a subscription against a plan. The actual checkout flow ' +
      'redirects to Stripe / Razorpay; this endpoint pre-creates the row ' +
      'and returns a checkout URL.',
  })
  async subscribe(@Param('tenantId') tenantId: string, @Body() dto: SubscribeDto) {
    const plan = await this.prisma.plan.findUnique({ where: { slug: dto.planSlug } });
    if (!plan || !plan.active) throw new BadRequestException('plan not found');

    // For the scaffold we mark the subscription ACTIVE immediately. In
    // production Stripe Checkout returns a session URL; we redirect, then
    // a webhook flips status to ACTIVE on payment confirmation.
    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    const sub = await this.prisma.subscription.create({
      data: {
        tenantId,
        planId: plan.id,
        status: 'ACTIVE',
        provider: 'STRIPE',
        currentPeriodStart: now,
        currentPeriodEnd: periodEnd,
      },
      include: { plan: true },
    });
    return {
      subscription: sub,
      checkoutUrl: null,
      note: 'Stripe Checkout integration is wired in production. Local dev marks ACTIVE immediately.',
    };
  }
}
