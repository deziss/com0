import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  TrialConversionService,
  type OfferKind,
} from './trial-conversion.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class StartTrialDto {
  @IsString() planTier!: string;
  @IsInt() @Min(1) durationDays!: number;
}

class ConvertDto {
  @IsUUID() subscriptionId!: string;
  @IsInt() @Min(0) revenueCents!: number;
}

class ActivityDto {
  @IsObject() activity!: Record<string, unknown>;
}

class ExtendOfferDto {
  @IsIn(['EXTEND', 'DISCOUNT', 'CREDIT', 'WAIVE_FEE']) kind!: OfferKind;
  @IsInt() @Min(1) value!: number;
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsString() expiresAt?: string;
}

class RespondOfferDto {
  @IsBoolean() accepted!: boolean;
}

@ApiTags('trial-conversion')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/trial')
export class TrialConversionController {
  constructor(private readonly trial: TrialConversionService) {}

  @Get('episodes')
  list(@Param('tenantId') tenantId: string) {
    return this.trial.listForTenant(tenantId);
  }

  @Post('episodes')
  @Audit('trial.start', { resourceType: 'TrialEpisode' })
  start(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: StartTrialDto,
  ) {
    const user = req.user as { id: string };
    return this.trial.startTrial({ tenantId, ...dto, startedBy: user.id });
  }

  @Post('episodes/:id/convert')
  @Audit('trial.convert', { resourceType: 'TrialEpisode' })
  convert(@Param('id') id: string, @Body() dto: ConvertDto) {
    return this.trial.convert({ episodeId: id, ...dto });
  }

  @Post('episodes/:id/cancel')
  @Audit('trial.cancel', { resourceType: 'TrialEpisode' })
  cancel(@Param('id') id: string) {
    return this.trial.cancel({ episodeId: id });
  }

  @Get('episodes/:id/activities')
  activities(@Param('id') id: string) {
    return this.trial.activitiesFor(id);
  }

  @Post('activities')
  @ApiOperation({
    summary:
      'Record a trial activity event. Recomputes the trial-health score, ' +
      'which drives the sales conversion-likelihood leaderboard.',
  })
  recordActivity(@Param('tenantId') tenantId: string, @Body() dto: ActivityDto) {
    return this.trial.recordActivity({
      tenantId,
      activity: dto.activity as Parameters<TrialConversionService['recordActivity']>[0]['activity'],
    });
  }

  @Post('episodes/:id/offers')
  @Audit('trial.offer.create', { resourceType: 'TrialOffer' })
  offer(
    @Req() req: Request,
    @Param('id') episodeId: string,
    @Body() dto: ExtendOfferDto,
  ) {
    const user = req.user as { id: string };
    return this.trial.extendOffer({ episodeId, ...dto, offeredBy: user.id });
  }

  @Post('offers/:offerId/respond')
  @Audit('trial.offer.respond', { resourceType: 'TrialOffer' })
  respondOffer(@Param('offerId') offerId: string, @Body() dto: RespondOfferDto) {
    return this.trial.respondToOffer({ offerId, accepted: dto.accepted });
  }

  @Get('episodes/:id/offers')
  offers(@Param('id') id: string) {
    return this.trial.offersFor(id);
  }
}

// Admin / sales surface — health leaderboard across all tenants.
@ApiTags('trial-conversion')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('admin/trial')
export class TrialConversionAdminController {
  constructor(private readonly trial: TrialConversionService) {}

  @Get('leaderboard')
  @ApiOperation({
    summary:
      'Top trials by health score — sales rep\'s "which 5 should I call ' +
      'today" list. Score is a transparent linear weighting of activity ' +
      'counters, not a black-box model.',
  })
  leaderboard(@Query('limit') limit?: string) {
    return this.trial.leaderboard(limit ? Number(limit) : 25);
  }
}
