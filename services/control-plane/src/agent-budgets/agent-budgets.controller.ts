import {
  Body,
  Controller,
  Delete,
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
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AgentBudgetsService } from './agent-budgets.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class UpsertDto {
  @IsOptional() @IsUUID() agentId?: string | null;
  @IsOptional() @IsInt() @Min(1) perRunMaxMicrosUsd?: number;
  @IsOptional() @IsInt() @Min(1) perDayMaxMicrosUsd?: number;
  @IsOptional() @IsNumber() @Min(0.05) @Max(1) softAlertFraction?: number;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

class CheckDto {
  @IsUUID() agentId!: string;
  @IsOptional() @IsInt() @Min(0) estimatedMicros?: number;
}

@ApiTags('agent-budgets')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/agent-budgets')
export class AgentBudgetsController {
  constructor(private readonly budgets: AgentBudgetsService) {}

  @Get()
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.budgets.list(tenantId, projectId);
  }

  @Post()
  @Audit('agent_budget.upsert', { resourceType: 'AgentBudget' })
  @ApiOperation({
    summary:
      'Set a budget. Pass `agentId` to scope to one agent; omit it for the project-wide ' +
      'default. Per-run cap rejects single runs that would exceed it; per-day cap pauses ' +
      'every agent in the project once the rolling 24h spend tops out.',
  })
  upsert(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: UpsertDto,
  ) {
    return this.budgets.upsert({ tenantId, projectId, ...dto });
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('agent_budget.delete', { resourceType: 'AgentBudget' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.budgets.remove(tenantId, id);
  }

  @Post('check')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Pre-flight check — would an agent run be allowed right now? Returns the verdict + ' +
      'today\'s spend + the headroom. Useful for the dashboard\'s "this run will cost ~X" ' +
      'preview.',
  })
  check(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CheckDto,
  ) {
    return this.budgets.canStartRun({
      tenantId,
      projectId,
      agentId: dto.agentId,
      estimatedMicros: dto.estimatedMicros,
    });
  }

  @Get('today')
  @ApiOperation({ summary: 'Today\'s spend total and applicable budget for this project.' })
  async today(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('agentId') agentId?: string,
  ) {
    const verdict = await this.budgets.canStartRun({
      tenantId,
      projectId,
      agentId: agentId ?? '00000000-0000-0000-0000-000000000000',
    });
    return verdict;
  }
}
