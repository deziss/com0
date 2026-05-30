import {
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
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsUUID,
  Min,
} from 'class-validator';
import {
  EngagementScoreService,
  type EngagementBucket,
  type EngagementEvent,
} from './engagement-score.service.js';

class RecordEventDto {
  @IsUUID() contactId!: string;
  @IsIn(['SEND', 'DELIVERED', 'BOUNCE', 'OPEN', 'CLICK', 'REPLY', 'OPT_OUT', 'SPAM_REPORT'])
  event!: EngagementEvent;
}

class BulkLookupDto {
  @IsArray() contactIds!: string[];
}

@ApiTags('engagement-score')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/engagement')
export class EngagementScoreController {
  constructor(private readonly engagement: EngagementScoreService) {}

  @Post('events')
  @ApiOperation({
    summary:
      'Record an interaction event. Score adjusts by a fixed signed delta ' +
      '(BOUNCE -8, OPEN +3, REPLY +10, OPT_OUT -60, SPAM_REPORT -80, …) and ' +
      'is clamped to 0..100. Bucket flips automatically based on the new score.',
  })
  record(@Param('tenantId') tenantId: string, @Body() dto: RecordEventDto) {
    return this.engagement.recordEvent({ tenantId, ...dto });
  }

  @Get('contacts/:contactId')
  get(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.engagement.get({ tenantId, contactId });
  }

  @Post('contacts/:contactId/recompute')
  @ApiOperation({
    summary:
      'Recompute score from raw counters. Use after a scoring-rule change ' +
      'or to debug "why is this score what it is".',
  })
  recompute(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.engagement.recomputeFromCounters({ tenantId, contactId });
  }

  @Post('bulk-lookup')
  @ApiOperation({
    summary:
      'Bulk-lookup buckets for N contacts. Segmentation/campaign builders ' +
      'use this to apply exclusion rules before send.',
  })
  bulk(@Param('tenantId') tenantId: string, @Body() dto: BulkLookupDto) {
    return this.engagement.bulkBuckets({ tenantId, contactIds: dto.contactIds });
  }

  @Get('distribution')
  distribution(@Param('tenantId') tenantId: string) {
    return this.engagement.bucketDistribution(tenantId);
  }

  @Get('buckets/:bucket')
  listByBucket(
    @Param('tenantId') tenantId: string,
    @Param('bucket') bucket: EngagementBucket,
    @Query('limit') limit?: string,
  ) {
    return this.engagement.listByBucket({
      tenantId,
      bucket,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

void IsInt;
void Min;
