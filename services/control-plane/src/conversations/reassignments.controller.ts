import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import type { Request } from 'express';
import {
  ReassignmentsService,
  type AssignmentKind,
  type Reason,
} from './reassignments.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class HandoffDto {
  @IsIn(['AGENT', 'TEAM', 'QUEUE', 'AI', 'UNASSIGNED']) toKind!: AssignmentKind;
  @IsOptional() @IsUUID() toId?: string;
  @IsIn([
    'EOD_HANDOFF',
    'OUT_OF_OFFICE',
    'ESCALATION',
    'SPECIALTY_REQUIRED',
    'CUSTOMER_REQUEST',
    'AUTO_ROUND_ROBIN',
    'AI_LOW_CONFIDENCE',
    'WORKFLOW',
    'POLICY',
  ])
  reason!: Reason;
  @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/:conversationId/reassignments')
export class ReassignmentsController {
  constructor(private readonly reassign: ReassignmentsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Hand-off timeline for a conversation. Backs the manager-facing "why does this customer ' +
      'keep getting bounced?" view.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.reassign.forConversation(tenantId, conversationId);
  }

  @Post()
  @HttpCode(201)
  @Audit('conversation.reassign', { resourceType: 'Conversation' })
  @ApiOperation({
    summary:
      'Hand off a conversation. Records the move + flips the live assignment in the same ' +
      'transaction so the timeline never disagrees with the inbox.',
  })
  handoff(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: HandoffDto,
  ) {
    const user = req.user as { id: string };
    return this.reassign.record({
      tenantId,
      projectId,
      conversationId,
      toKind: dto.toKind,
      toId: dto.toId ?? null,
      reason: dto.reason,
      notes: dto.notes,
      actorId: user.id,
      actorKind: 'OPERATOR',
    });
  }
}

// Project-level metrics surface; mounted at a different prefix because
// it's not scoped to a single conversation.
@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/reassignment-metrics')
export class ReassignmentMetricsController {
  constructor(private readonly reassign: ReassignmentsService) {}

  @Get()
  @ApiOperation({
    summary:
      'Project-level reassignment metrics — total hand-offs, by-reason histogram, average ' +
      'hand-offs per conversation, count of "bounced" conversations (≥ 3 hand-offs). Drives ' +
      'the headcount conversation: lots of ESCALATION + SPECIALTY_REQUIRED means Tier-2 ' +
      'capacity is short.',
  })
  metrics(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('days') days?: string,
  ) {
    return this.reassign.metrics(tenantId, projectId, days ? Number(days) : 7);
  }
}
