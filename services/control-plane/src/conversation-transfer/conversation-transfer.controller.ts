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
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import type { Request } from 'express';
import {
  ConversationTransferService,
  type SourceKind,
  type TargetKind,
} from './conversation-transfer.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class InitiateDto {
  @IsUUID() conversationId!: string;
  @IsIn(['AGENT', 'AI', 'QUEUE', 'SYSTEM']) sourceKind!: SourceKind;
  @IsOptional() @IsUUID() sourceId?: string;
  @IsIn(['AGENT', 'AI', 'QUEUE']) targetKind!: TargetKind;
  @IsOptional() @IsUUID() targetId?: string;
  @IsString() reason!: string;
  @IsOptional() @IsString() handoffNote?: string;
}

class RejectDto {
  @IsString() reason!: string;
}

@ApiTags('conversation-transfer')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/transfers')
export class ConversationTransferController {
  constructor(private readonly transfers: ConversationTransferService) {}

  @Post()
  @Audit('conversation.transfer.initiate', { resourceType: 'ConversationTransfer' })
  @ApiOperation({
    summary:
      'Initiate a transfer. Conversation enters PENDING; only one PENDING ' +
      'transfer per conversation at a time. Pending rows expire after 5 ' +
      'minutes so a dropped agent doesn\'t freeze the thread.',
  })
  initiate(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: InitiateDto,
  ) {
    const user = req.user as { id: string };
    return this.transfers.initiate({ tenantId, projectId, ...dto, initiatedBy: user.id });
  }

  @Post(':id/accept')
  @Audit('conversation.transfer.accept', { resourceType: 'ConversationTransfer' })
  accept(@Req() req: Request, @Param('id') id: string) {
    const user = req.user as { id: string };
    return this.transfers.accept({ transferId: id, actionedBy: user.id });
  }

  @Post(':id/reject')
  @Audit('conversation.transfer.reject', { resourceType: 'ConversationTransfer' })
  reject(@Req() req: Request, @Param('id') id: string, @Body() dto: RejectDto) {
    const user = req.user as { id: string };
    return this.transfers.reject({ transferId: id, actionedBy: user.id, reason: dto.reason });
  }

  @Get('chain/:conversationId')
  chain(@Param('conversationId') conversationId: string) {
    return this.transfers.chainFor(conversationId);
  }

  @Get('inbox')
  inbox(
    @Param('tenantId') tenantId: string,
    @Query('targetKind') targetKind: TargetKind,
    @Query('targetId') targetId: string,
  ) {
    return this.transfers.pendingForTarget({ tenantId, targetKind, targetId });
  }

  @Get('analytics/reasons')
  reasons(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.transfers.reasonBreakdown(tenantId, days ? Number(days) : 30);
  }

  @Get('analytics/latency')
  latency(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.transfers.acceptanceLatency(tenantId, days ? Number(days) : 30);
  }
}
