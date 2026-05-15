import { Body, Controller, Get, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsObject, IsOptional, IsString } from 'class-validator';
import type { Request } from 'express';
import { AgentService } from './agent.service.js';
import type { ApiKeyPrincipal } from '../auth/api-key.service.js';

class InvokeAgentDto {
  @IsString() agentId!: string;
  @IsObject() input!: Record<string, unknown>;
  @IsOptional() @IsString() conversationId?: string;
  @IsOptional() @IsString() triggerSource?: string;
}

@ApiTags('agents')
@Controller('agents')
export class AgentController {
  constructor(private readonly agents: AgentService) {}

  @Post('invoke')
  @ApiSecurity('apikey')
  @UseGuards(AuthGuard('apikey'))
  @ApiOperation({
    summary:
      'Invoke an AI agent. Returns immediately with a runId; subscribe to the agent.run.* webhook topics or stream events to follow progress.',
  })
  invoke(@Req() req: Request, @Body() dto: InvokeAgentDto) {
    const principal = req.user as ApiKeyPrincipal;
    if (!principal.projectId) {
      throw new Error('this endpoint requires a project-scoped API key');
    }
    return this.agents.invoke({
      tenantId: principal.tenantId,
      projectId: principal.projectId,
      agentId: dto.agentId,
      conversationId: dto.conversationId,
      input: dto.input,
      triggerSource: dto.triggerSource,
    });
  }

  @Get('runs/:runId')
  @ApiSecurity('apikey')
  @UseGuards(AuthGuard('apikey'))
  getRun(@Req() req: Request, @Param('runId') runId: string) {
    const principal = req.user as ApiKeyPrincipal;
    return this.agents.getRun(principal.tenantId, runId);
  }
}
