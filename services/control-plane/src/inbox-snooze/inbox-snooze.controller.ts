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
import { IsIn, IsInt, IsOptional, IsString, IsUUID } from 'class-validator';
import type { Request } from 'express';
import { InboxSnoozeService, type WakeKind } from './inbox-snooze.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class SnoozeDto {
  @IsUUID() projectId!: string;
  @IsUUID() conversationId!: string;
  @IsOptional() @IsString() reason?: string;
  @IsIn(['TIME', 'CUSTOMER_REPLY', 'EXTERNAL_EVENT', 'NEVER']) wakeKind!: WakeKind;
  @IsOptional() @IsString() wakeAt?: string;
  @IsOptional() @IsInt() wakePriorityBump?: number;
  @IsOptional() @IsString() wakeAssignTo?: string;
  @IsOptional() @IsUUID() wakeTargetId?: string;
}

class UnsnoozeDto {
  @IsString() reason!: string;
}

class ExternalEventDto {
  @IsString() eventName!: string;
}

@ApiTags('inbox-snooze')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/snoozes')
export class InboxSnoozeController {
  constructor(private readonly snooze: InboxSnoozeService) {}

  @Post()
  @Audit('inbox.snooze', { resourceType: 'ConversationSnooze' })
  @ApiOperation({
    summary:
      'Pull a conversation off the active queue. wake_kind controls return: ' +
      'TIME (auto-wake at wake_at), CUSTOMER_REPLY (waker = next inbound), ' +
      'EXTERNAL_EVENT (waker = a named webhook), NEVER (manual unsnooze only).',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Body() dto: SnoozeDto,
  ) {
    const user = req.user as { id: string };
    return this.snooze.snooze({
      tenantId,
      ...dto,
      snoozedBy: user.id,
    });
  }

  @Post('conversations/:id/unsnooze')
  @Audit('inbox.unsnooze', { resourceType: 'ConversationSnooze' })
  unsnooze(@Param('id') conversationId: string, @Body() dto: UnsnoozeDto) {
    return this.snooze.unsnooze({ conversationId, reason: dto.reason });
  }

  @Get('conversations/:id')
  isSnoozed(@Param('id') conversationId: string) {
    return this.snooze.isSnoozed(conversationId);
  }

  @Get('conversations/:id/history')
  history(@Param('id') conversationId: string) {
    return this.snooze.history(conversationId);
  }

  @Get('mine')
  mine(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Query('limit') limit?: string,
  ) {
    const user = req.user as { id: string };
    return this.snooze.snoozedForAgent({
      tenantId,
      agentId: user.id,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Post('conversations/:id/external-event')
  externalEvent(@Param('id') conversationId: string, @Body() dto: ExternalEventDto) {
    return this.snooze.wakeByExternalEvent({ conversationId, eventName: dto.eventName });
  }
}
