import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import {
  ConversationSlaService,
  type SlaType,
} from './conversation-sla.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreatePolicyDto {
  @IsString() projectId!: string;
  @IsString() name!: string;
  @IsOptional() @IsIn(['HIGH','MEDIUM','LOW','DEFAULT']) priority?: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsInt() @Min(1) firstResponseMinutes?: number;
  @IsOptional() @IsInt() @Min(1) nextResponseMinutes?: number;
  @IsOptional() @IsInt() @Min(1) resolutionHours?: number;
  @IsOptional() @IsBoolean() businessHoursOnly?: boolean;
  @IsOptional() @IsObject() businessHoursJson?: Record<string, unknown>;
}

class AddEscalationDto {
  @IsIn(['FIRST_RESPONSE','NEXT_RESPONSE','RESOLUTION']) slaType!: SlaType;
  @IsInt() @Min(0) warnMinutesBefore!: number;
  @IsArray() actions!: string[];
  @IsOptional() @IsUUID() reassignToTeamId?: string;
  @IsOptional() @IsUUID() autoReplyTemplateId?: string;
  @IsOptional() @IsUUID() webhookId?: string;
  @IsOptional() @IsBoolean() onBreach?: boolean;
}

class SetDeadlinesDto {
  deadlines!: Array<{
    conversationId: string;
    tenantId: string;
    policyId: string;
    slaType: SlaType;
    dueAt: string;
  }>;
}

@ApiTags('conversation-sla')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/conversation-sla')
export class ConversationSlaController {
  constructor(private readonly svc: ConversationSlaService) {}

  // ---------- Policies -----------------------------------------------------

  @Get('policies')
  listPolicies(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
  ) {
    return this.svc.listPolicies(tenantId, projectId);
  }

  @Post('policies')
  @Audit('conversation_sla.policy.create', { resourceType: 'ConversationSlaPolicy' })
  createPolicy(@Param('tenantId') tenantId: string, @Body() dto: CreatePolicyDto) {
    return this.svc.createPolicy({ tenantId, ...dto });
  }

  @Post('policies/:id/enabled')
  @HttpCode(200)
  @Audit('conversation_sla.policy.set_enabled', { resourceType: 'ConversationSlaPolicy' })
  setEnabled(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: { enabled: boolean },
  ) {
    return this.svc.setEnabled(id, tenantId, body.enabled);
  }

  @Post('policies/:id/escalations')
  @Audit('conversation_sla.escalation.add', { resourceType: 'ConversationSlaEscalation' })
  addEscalation(
    @Param('tenantId') tenantId: string,
    @Param('id') policyId: string,
    @Body() dto: AddEscalationDto,
  ) {
    return this.svc.addEscalation(policyId, tenantId, dto);
  }

  @Get('policies/:id/escalations')
  listEscalations(@Param('id') policyId: string) {
    return this.svc.listEscalations(policyId);
  }

  // ---------- Conversation deadlines ---------------------------------------

  @Get('conversations/:conversationId/deadlines')
  listDeadlines(@Param('conversationId') conversationId: string) {
    return this.svc.listDeadlines(conversationId);
  }

  @Post('conversations/:conversationId/deadlines/:deadlineId/resolve')
  @HttpCode(204)
  async resolveDeadline(
    @Param('deadlineId') deadlineId: string,
    @Body() body: { outcome: 'MET' | 'CANCELLED' },
  ) {
    await this.svc.resolveDeadline(deadlineId, body.outcome);
  }

  // ---------- Reports ------------------------------------------------------

  @Get('breaches')
  listBreaches(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId?: string,
    @Query('slaType') slaType?: SlaType,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listBreaches(tenantId, {
      projectId, slaType, from, to,
      limit: limit ? parseInt(limit, 10) : 100,
    });
  }

  @Get('compliance')
  @ApiOperation({ summary: 'SLA compliance % by type for a project over the last N days.' })
  compliance(
    @Param('tenantId') tenantId: string,
    @Query('projectId') projectId: string,
    @Query('days') days?: string,
  ) {
    return this.svc.slaComplianceStats(tenantId, projectId, days ? parseInt(days, 10) : 30);
  }
}

// ---------- Internal: conversation engine + sweep ------------------------

@ApiTags('conversation-sla')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/conversation-sla')
export class ConversationSlaInternalController {
  constructor(private readonly svc: ConversationSlaService) {}

  @Post('deadlines')
  @HttpCode(204)
  @ApiOperation({ summary: 'Conversation engine: set SLA deadlines when a conversation is created or re-prioritised.' })
  async setDeadlines(@Body() dto: SetDeadlinesDto) {
    await this.svc.setDeadlines(dto.deadlines);
  }

  @Post('sweep')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cron-callable: mark overdue deadlines as BREACHED, fire escalations.' })
  sweep() {
    return this.svc.sweepDeadlines();
  }
}
