import {
  Controller, Get, Post, Patch, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import {
  IsString, IsOptional, IsIn, IsDateString, IsInt, IsObject, Min,
} from 'class-validator';
import { ScheduledMessagesService } from './scheduled-messages.service.js';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'IN_APP', 'RCS', 'VOICE'] as const;

class ScheduleDto {
  @IsIn(CHANNELS) channel!: string;
  @IsString() toAddress!: string;
  @IsOptional() @IsString() contactId?: string;
  @IsOptional() @IsString() templateId?: string;
  @IsOptional() @IsObject() payloadJson?: Record<string, any>;
  @IsDateString() sendAt!: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsString() idempotencyKey?: string;
  @IsOptional() @IsString() recurrenceRule?: string;
  @IsOptional() @IsInt() @Min(1) maxOccurrences?: number;
  @IsString() createdBy!: string;
  @IsString() tenantId!: string;
}

class RescheduleDto {
  @IsDateString() sendAt!: string;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/scheduled-messages')
export class ScheduledMessagesController {
  constructor(private readonly svc: ScheduledMessagesService) {}

  @Get()
  list(
    @Param('projectId') projectId: string,
    @Query('status') status?: string,
    @Query('channel') channel?: string,
    @Query('from') from?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    return this.svc.list(projectId, {
      status, channel,
      from:   from   ? new Date(from)       : undefined,
      limit:  limit  ? parseInt(limit, 10)  : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
    });
  }

  @Get(':id')
  get(@Param('id') id: string, @Param('projectId') projectId: string) {
    return this.svc.get(id, projectId);
  }

  @Get(':id/runs')
  runs(@Param('id') id: string) {
    return this.svc.getRunHistory(id);
  }

  @Post()
  schedule(@Param('projectId') projectId: string, @Body() body: ScheduleDto) {
    return this.svc.schedule(projectId, body.tenantId, body.createdBy, {
      ...body, sendAt: new Date(body.sendAt),
    });
  }

  @Patch(':id/cancel')
  cancel(
    @Param('id') id: string,
    @Param('projectId') projectId: string,
    @Body('reason') reason?: string,
  ) {
    return this.svc.cancel(id, projectId, reason);
  }

  @Patch(':id/reschedule')
  reschedule(
    @Param('id') id: string,
    @Param('projectId') projectId: string,
    @Body() body: RescheduleDto,
  ) {
    return this.svc.reschedule(id, projectId, new Date(body.sendAt));
  }
}

@Controller('internal/scheduled-messages')
export class ScheduledMessagesInternalController {
  constructor(private readonly svc: ScheduledMessagesService) {}

  @Post('claim-due')
  @HttpCode(HttpStatus.OK)
  claimDue(@Query('limit') limit?: string) {
    return this.svc.claimDue(limit ? parseInt(limit, 10) : 100);
  }

  @Patch(':id/sent')
  markSent(@Param('id') id: string, @Body('messageId') messageId: string) {
    return this.svc.markSent(id, messageId);
  }

  @Patch(':id/failed')
  markFailed(@Param('id') id: string, @Body('errorMsg') errorMsg: string) {
    return this.svc.markFailed(id, errorMsg);
  }
}
