import {
  Controller, Get, Post, Delete, Body, Param, Query,
  UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { IsString, IsOptional, IsInt, Min, Max } from 'class-validator';
import { ContactTimelineService, TimelineActorType } from './contact-timeline.service.js';

class AppendEventDto {
  @IsString() eventType!: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsString() messageId?: string;
  @IsOptional() @IsString() conversationId?: string;
  @IsOptional() @IsString() actorType?: string;
  @IsOptional() @IsString() actorId?: string;
  @IsString() summary!: string;
  @IsOptional() metadataJson?: Record<string, any>;
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/contacts/:contactId/timeline')
export class ContactTimelineController {
  constructor(private readonly svc: ContactTimelineService) {}

  @Get()
  list(
    @Param('projectId') projectId: string,
    @Param('contactId') contactId: string,
    @Query('channel') channel?: string,
    @Query('eventType') eventType?: string,
    @Query('actorType') actorType?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.list(projectId, contactId, {
      channel, eventType, actorType,
      from:   from   ? new Date(from)   : undefined,
      to:     to     ? new Date(to)     : undefined,
      cursor: cursor ? new Date(cursor) : undefined,
      limit:  limit  ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('event-types')
  eventTypes(@Param('projectId') projectId: string, @Param('contactId') contactId: string) {
    return this.svc.getEventTypes(projectId, contactId);
  }

  @Get('pins')
  listPins(@Param('projectId') projectId: string, @Param('contactId') contactId: string) {
    return this.svc.listPinnedEvents(projectId, contactId);
  }

  @Post('events/:eventId/pin')
  @HttpCode(HttpStatus.OK)
  pin(
    @Param('eventId') eventId: string,
    @Body('pinnedBy') pinnedBy: string,
    @Body('note') note?: string,
  ) {
    return this.svc.pinEvent(eventId, pinnedBy, note);
  }

  @Delete('events/:eventId/pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  unpin(@Param('eventId') eventId: string, @Body('pinnedBy') pinnedBy: string) {
    return this.svc.unpinEvent(eventId, pinnedBy);
  }
}

@UseGuards(AuthGuard('jwt'))
@Controller('projects/:projectId/timeline')
export class ContactTimelineProjectController {
  constructor(private readonly svc: ContactTimelineService) {}

  @Get('recent')
  recent(@Param('projectId') projectId: string, @Query('channel') channel?: string, @Query('limit') limit?: string) {
    return this.svc.recentActivity(projectId, {
      channel, limit: limit ? parseInt(limit, 10) : undefined,
    });
  }
}

@Controller('internal/timeline')
export class ContactTimelineInternalController {
  constructor(private readonly svc: ContactTimelineService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  append(@Body() body: {
    projectId: string; contactId: string;
    eventType: string; channel?: string; messageId?: string;
    conversationId?: string; actorType?: string; actorId?: string;
    summary: string; metadataJson?: Record<string, any>; occurredAt?: string;
  }) {
    return this.svc.append(body.projectId, body.contactId, {
      ...body,
      actorType: body.actorType as TimelineActorType | undefined,
      occurredAt: body.occurredAt ? new Date(body.occurredAt) : undefined,
    });
  }

  @Post('batch')
  @HttpCode(HttpStatus.OK)
  appendBatch(@Body('events') events: any[]) {
    return this.svc.appendBatch(events[0]?.projectId ?? '', events);
  }
}
