// Rate limits + budgets — project-level controls.
//
// Two adjacent concerns share this module because they both gate the
// dispatcher's send loop and have the same authorization surface:
//
//   - RateLimit: per-second / per-minute / per-day caps. Token-bucket
//     enforced in Redis by the dispatchers.
//   - Budget: spend caps with soft (alert) + hard (block/throttle)
//     thresholds. Computed nightly by the billing-aggregator using
//     UsageRecord rows, but the configuration lives here.

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  ArrayMaxSize,
  IsArray,
  IsEmail,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { PrismaService } from '../common/prisma.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const CHANNELS = [
  'EMAIL',
  'SMS',
  'WHATSAPP',
  'RCS',
  'VOICE',
  'PUSH',
  'IN_APP',
  'INSTAGRAM',
  'MESSENGER',
  'TELEGRAM',
  'LINE',
  'X_DM',
  'DISCORD',
  'SLACK_DM',
] as const;

class CreateRateLimitDto {
  @IsIn(['TENANT', 'PROJECT', 'PROJECT_CHANNEL']) scope!: 'TENANT' | 'PROJECT' | 'PROJECT_CHANNEL';
  @IsOptional() @IsIn(CHANNELS) channel?: (typeof CHANNELS)[number];
  @IsInt() @Min(0) @Max(100_000) limitPerSecond!: number;
  @IsInt() @Min(0) @Max(10_000_000) limitPerMinute!: number;
  @IsInt() @Min(0) @Max(1_000_000_000) limitPerDay!: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) burstSize?: number;
}

class CreateBudgetDto {
  @IsOptional() @IsIn(CHANNELS) channel?: (typeof CHANNELS)[number];
  @IsIn(['DAILY', 'WEEKLY', 'MONTHLY']) period!: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  /** Cents (USD). Stored as BigInt; we accept JSON Number up to 2^53. */
  @IsInt() @Min(0) amountCents!: number;
  @IsOptional() @IsString() currency?: string;
  @IsOptional() @IsInt() @Min(1) @Max(100) softPct?: number;
  @IsOptional() @IsIn(['ALERT_ONLY', 'THROTTLE', 'HARD_BLOCK'])
  hardAction?: 'ALERT_ONLY' | 'THROTTLE' | 'HARD_BLOCK';
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsEmail({}, { each: true }) alertEmails?: string[];
  @IsOptional() @IsString() alertWebhook?: string;
}

@ApiTags('limits')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId')
export class LimitsController {
  constructor(private readonly prisma: PrismaService) {}

  // ---------------- Rate limits ----------------

  @Get('rate-limits')
  listRateLimits(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.prisma.rateLimit.findMany({
      where: { tenantId, projectId },
      orderBy: [{ scope: 'asc' }, { channel: 'asc' }],
    });
  }

  @Post('rate-limits')
  @Audit('rate_limit.create', { resourceType: 'RateLimit' })
  async createRateLimit(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateRateLimitDto,
  ) {
    if (dto.scope === 'PROJECT_CHANNEL' && !dto.channel) {
      throw new BadRequestException('channel required for PROJECT_CHANNEL scope');
    }
    return this.prisma.rateLimit.create({
      data: {
        tenantId,
        projectId,
        scope: dto.scope,
        channel: dto.channel ?? null,
        limitPerSecond: dto.limitPerSecond,
        limitPerMinute: dto.limitPerMinute,
        limitPerDay: dto.limitPerDay,
        burstSize: dto.burstSize ?? 0,
      },
    });
  }

  @Delete('rate-limits/:id')
  @HttpCode(204)
  @Audit('rate_limit.delete', { resourceType: 'RateLimit', resourceIdParam: 'id' })
  async deleteRateLimit(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const found = await this.prisma.rateLimit.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!found) throw new BadRequestException('rate limit not found');
    await this.prisma.rateLimit.delete({ where: { id } });
  }

  // ---------------- Budgets ----------------

  @Get('budgets')
  listBudgets(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.prisma.budget.findMany({
      where: { tenantId, projectId },
      orderBy: [{ period: 'asc' }, { channel: 'asc' }],
    });
  }

  @Post('budgets')
  @Audit('budget.create', { resourceType: 'Budget' })
  async createBudget(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateBudgetDto,
  ) {
    return this.prisma.budget.create({
      data: {
        tenantId,
        projectId,
        channel: dto.channel ?? null,
        period: dto.period,
        amountCents: BigInt(dto.amountCents),
        currency: dto.currency ?? 'USD',
        softPct: dto.softPct ?? 80,
        hardAction: dto.hardAction ?? 'THROTTLE',
        alertEmails: dto.alertEmails ?? [],
        alertWebhook: dto.alertWebhook ?? null,
      },
    });
  }

  @Delete('budgets/:id')
  @HttpCode(204)
  @Audit('budget.delete', { resourceType: 'Budget', resourceIdParam: 'id' })
  async deleteBudget(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') id: string,
  ) {
    const found = await this.prisma.budget.findFirst({
      where: { id, tenantId, projectId },
    });
    if (!found) throw new BadRequestException('budget not found');
    await this.prisma.budget.delete({ where: { id } });
  }
}
