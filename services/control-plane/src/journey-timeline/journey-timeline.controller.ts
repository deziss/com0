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
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import {
  JourneyTimelineService,
  type Severity,
} from './journey-timeline.service.js';

class RecordEventDto {
  @IsUUID() projectId!: string;
  @IsUUID() contactId!: string;
  @IsString() kind!: string;
  @IsOptional() @IsString() sourceType?: string;
  @IsOptional() @IsUUID() sourceId?: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsObject() payload?: Record<string, unknown>;
  @IsOptional() @IsIn(['INFO', 'SUCCESS', 'WARNING', 'ERROR']) severity?: Severity;
  @IsOptional() @IsString() occurredAt?: string;
}

class RecordBulkDto {
  @IsArray() events!: RecordEventDto[];
}

@ApiTags('journey-timeline')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/journey')
export class JourneyTimelineController {
  constructor(private readonly journey: JourneyTimelineService) {}

  @Post('events')
  @ApiOperation({
    summary:
      'Emit a journey event. Producers in other modules call this when ' +
      'something interesting happens to a contact. Payloads cap at 4KB so ' +
      'the timeline stays cheap to scan.',
  })
  record(@Param('tenantId') tenantId: string, @Body() dto: RecordEventDto) {
    return this.journey.record({ tenantId, ...dto });
  }

  @Post('events/bulk')
  recordBulk(@Param('tenantId') tenantId: string, @Body() dto: RecordBulkDto) {
    return this.journey.recordBulk(dto.events.map((e) => ({ tenantId, ...e })));
  }

  @Get('contacts/:contactId/timeline')
  @ApiOperation({
    summary:
      'Chronological timeline for one contact. Cursor-based pagination ' +
      '(opaque base64 cursor). Optional kindPrefix narrows to e.g. ' +
      '"message." to filter the noise out.',
  })
  timeline(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('kindPrefix') kindPrefix?: string,
    @Query('since') since?: string,
    @Query('until') until?: string,
  ) {
    return this.journey.timelineForContact({
      tenantId,
      contactId,
      cursor,
      limit: limit ? Number(limit) : undefined,
      kindPrefix,
      since,
      until,
    });
  }

  @Get('contacts/:contactId/breakdown')
  breakdown(
    @Param('tenantId') tenantId: string,
    @Param('contactId') contactId: string,
    @Query('days') days?: string,
  ) {
    return this.journey.kindBreakdown({
      tenantId,
      contactId,
      days: days ? Number(days) : 90,
    });
  }

  @Get('source/:sourceType/:sourceId')
  bySource(
    @Param('tenantId') tenantId: string,
    @Param('sourceType') sourceType: string,
    @Param('sourceId') sourceId: string,
  ) {
    return this.journey.eventsBySource({ tenantId, sourceType, sourceId });
  }
}
