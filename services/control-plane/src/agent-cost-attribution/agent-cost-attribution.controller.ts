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
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Min,
} from 'class-validator';
import {
  AgentCostAttributionService,
  type ToolKind,
  type ToolOutcome,
} from './agent-cost-attribution.service.js';

class RecordCallDto {
  @IsUUID() projectId!: string;
  @IsUUID() agentId!: string;
  @IsUUID() agentRunId!: string;
  @IsIn(['LLM', 'TOOL', 'RAG', 'TRANSCRIPTION', 'TTS', 'EXTERNAL_API']) kind!: ToolKind;
  @IsString() target!: string;
  @IsOptional() @IsInt() @Min(0) inputTokens?: number;
  @IsOptional() @IsInt() @Min(0) outputTokens?: number;
  @IsOptional() @IsInt() @Min(0) cacheReadTokens?: number;
  @IsOptional() @IsInt() @Min(0) cacheWriteTokens?: number;
  @IsInt() @Min(0) costMillicents!: number;
  @IsOptional() @IsInt() @Min(0) latencyMs?: number;
  @IsOptional() @IsIn(['OK', 'ERROR', 'TIMEOUT']) outcome?: ToolOutcome;
  @IsOptional() @IsString() errorMessage?: string;
  @IsOptional() @IsObject() metadata?: Record<string, unknown>;
}

@ApiTags('agent-cost-attribution')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/agent-costs')
export class AgentCostAttributionController {
  constructor(private readonly costs: AgentCostAttributionService) {}

  @Post('calls')
  @ApiOperation({
    summary:
      'Record one tool/LLM/RAG/tts call inside an agent run. Cost is in ' +
      'millicents (1/1000 USD cent) so $0.0003 calls keep their precision. ' +
      'The agent runtime calls this on every interior step.',
  })
  record(@Param('tenantId') tenantId: string, @Body() dto: RecordCallDto) {
    return this.costs.record({ tenantId, ...dto });
  }

  @Get('runs/:runId/calls')
  runCalls(@Param('runId') runId: string) {
    return this.costs.runCalls(runId);
  }

  @Get('agents/:agentId/breakdown')
  agentBreakdown(
    @Param('tenantId') tenantId: string,
    @Param('agentId') agentId: string,
    @Query('days') days?: string,
  ) {
    return this.costs.agentBreakdown({
      tenantId,
      agentId,
      days: days ? Number(days) : 30,
    });
  }

  @Get('breakdown')
  tenantBreakdown(@Param('tenantId') tenantId: string, @Query('days') days?: string) {
    return this.costs.tenantBreakdownByKind({ tenantId, days: days ? Number(days) : 30 });
  }

  @Get('top-agents')
  topAgents(
    @Param('tenantId') tenantId: string,
    @Query('days') days?: string,
    @Query('limit') limit?: string,
  ) {
    return this.costs.topAgentsBySpend({
      tenantId,
      days: days ? Number(days) : 30,
      limit: limit ? Number(limit) : undefined,
    });
  }
}
