import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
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
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import {
  InboundRoutingService,
  type InboundAction,
  type MatchMode,
} from './inbound-routing.service.js';
import { Audit } from '../audit/audit.interceptor.js';

const ACTIONS = ['WEBHOOK','AGENT_INBOX','IVR_FLOW','AUTO_REPLY','AI_AGENT','BLOCK'] as const;

class CreateRuleDto {
  @IsString() channel!: string;
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsInt() @Min(1) priority?: number;
  @IsOptional() @IsIn(['ALL','ANY']) matchMode?: MatchMode;
  @IsOptional() @IsString() keyword?: string;
  @IsOptional() @IsString() bodyRegex?: string;
  @IsOptional() @IsArray() senderCountries?: string[];
  @IsOptional() @IsString() senderPrefix?: string;
  @IsOptional() @IsString() timeWindow?: string;
  @IsOptional() @IsInt() daysOfWeek?: number;
  @IsIn(ACTIONS) action!: InboundAction;
  @IsOptional() @IsUUID() webhookId?: string;
  @IsOptional() @IsUUID() ivrFlowId?: string;
  @IsOptional() @IsUUID() autoReplyTemplateId?: string;
  @IsOptional() @IsUUID() aiAgentId?: string;
  @IsOptional() @IsBoolean() fallthroughOnError?: boolean;
}

class UpdateRuleDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsInt() @Min(1) priority?: number;
  @IsOptional() @IsIn(['ALL','ANY']) matchMode?: MatchMode;
  @IsOptional() @IsString() keyword?: string;
  @IsOptional() @IsString() bodyRegex?: string;
  @IsOptional() @IsArray() senderCountries?: string[];
  @IsOptional() @IsString() senderPrefix?: string;
  @IsOptional() @IsString() timeWindow?: string;
  @IsOptional() @IsInt() daysOfWeek?: number;
  @IsOptional() @IsIn(ACTIONS) action?: InboundAction;
  @IsOptional() @IsUUID() webhookId?: string;
  @IsOptional() @IsUUID() ivrFlowId?: string;
  @IsOptional() @IsUUID() autoReplyTemplateId?: string;
  @IsOptional() @IsUUID() aiAgentId?: string;
  @IsOptional() @IsBoolean() fallthroughOnError?: boolean;
  @IsOptional() @IsBoolean() enabled?: boolean;
}

class TestPayloadDto {
  @IsOptional() @IsString() fromNumber?: string;
  @IsOptional() @IsString() toNumber?: string;
  @IsOptional() @IsString() body?: string;
  @IsOptional() @IsString() country?: string;
  @IsOptional() @IsString() channel?: string;
  @IsOptional() @IsString() localTime?: string;
  @IsOptional() @IsInt() dayOfWeek?: number;
}

@ApiTags('inbound-routing')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/inbound-routing')
export class InboundRoutingController {
  constructor(private readonly svc: InboundRoutingService) {}

  @Get('rules')
  listRules(
    @Param('projectId') projectId: string,
    @Query('channel') channel?: string,
  ) {
    return this.svc.listRules(projectId, channel);
  }

  @Get('rules/:id')
  getRule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.svc.getRule(id, tenantId);
  }

  @Post('rules')
  @Audit('inbound_routing.rule.create', { resourceType: 'InboundRoutingRule' })
  createRule(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateRuleDto,
  ) {
    return this.svc.createRule({ tenantId, projectId, ...dto });
  }

  @Put('rules/:id')
  @Audit('inbound_routing.rule.update', { resourceType: 'InboundRoutingRule' })
  updateRule(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateRuleDto,
  ) {
    return this.svc.updateRule(id, tenantId, dto);
  }

  @Delete('rules/:id')
  @HttpCode(204)
  @Audit('inbound_routing.rule.delete', { resourceType: 'InboundRoutingRule' })
  async deleteRule(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.svc.deleteRule(id, tenantId);
  }

  @Post('test')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Dry-run a hypothetical inbound payload against current rules. ' +
      'Returns which rule would fire and the full evaluation log.',
  })
  test(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: TestPayloadDto,
  ) {
    return this.svc.testRule(projectId, tenantId, dto);
  }

  @Get('test-results')
  listTestResults(
    @Param('projectId') projectId: string,
    @Query('limit') limit?: string,
  ) {
    return this.svc.listTestResults(projectId, limit ? parseInt(limit, 10) : 20);
  }
}

// ---------- Internal: dispatcher hot-path --------------------------------

@ApiTags('inbound-routing')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('internal/inbound-routing')
export class InboundRoutingInternalController {
  constructor(private readonly svc: InboundRoutingService) {}

  @Post('evaluate')
  @HttpCode(200)
  @ApiOperation({ summary: 'inbound-receiver RPC: evaluate rules for a given project+channel+payload.' })
  evaluate(
    @Query('projectId') projectId: string,
    @Query('channel') channel: string,
    @Body() dto: TestPayloadDto,
  ) {
    return this.svc.evaluate(projectId, channel, dto);
  }
}
