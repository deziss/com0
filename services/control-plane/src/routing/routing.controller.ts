// Inbound routing rule endpoints.

import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsObject, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';
import { RoutingService, type Action, type InboundEnvelope, type MatchExpr } from './routing.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateRuleDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsInt() @Min(1) @Max(10_000) priority?: number;
  @IsObject() match!: MatchExpr;
  @IsObject() action!: Action;
}

class UpdateRuleDto {
  @IsOptional() @IsString() name?: string;
  @IsOptional() @IsString() description?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(10_000) priority?: number;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsObject() match?: MatchExpr;
  @IsOptional() @IsObject() action?: Action;
}

class ReorderDto {
  @IsArray() @ArrayMaxSize(500) @IsUUID(undefined, { each: true })
  ids!: string[];
}

class SimulateDto {
  @IsObject() envelope!: InboundEnvelope;
}

@ApiTags('routing')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/routing/rules')
export class RoutingController {
  constructor(private readonly routing: RoutingService) {}

  @Get()
  @ApiOperation({ summary: 'List routing rules for this project, in priority order.' })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.routing.list(tenantId, projectId);
  }

  @Post()
  @Audit('routing.create_rule', { resourceType: 'RoutingRule' })
  @ApiOperation({
    summary:
      'Create a routing rule. Rules are evaluated in priority order (lower runs first); ' +
      'the first match wins.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateRuleDto,
  ) {
    return this.routing.create({ tenantId, projectId, ...dto });
  }

  @Patch(':id')
  @Audit('routing.update_rule', { resourceType: 'RoutingRule' })
  @ApiOperation({ summary: 'Update an existing rule.' })
  update(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateRuleDto,
  ) {
    return this.routing.update(tenantId, id, dto);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audit('routing.delete_rule', { resourceType: 'RoutingRule' })
  @ApiOperation({ summary: 'Delete a rule.' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.routing.remove(tenantId, id);
  }

  @Post('reorder')
  @HttpCode(200)
  @Audit('routing.reorder_rules', { resourceType: 'RoutingRule' })
  @ApiOperation({
    summary:
      'Reorder rules by sending the new id list. Easier UX than per-row PATCH; the dashboard ' +
      'drag-and-drop calls this on drop.',
  })
  reorder(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ReorderDto,
  ) {
    return this.routing.reorder(tenantId, projectId, dto.ids);
  }

  @Post('simulate')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Try a sample envelope against the live ruleset and see which rule (if any) matches. ' +
      'Useful for testing before enabling a new rule on real traffic.',
  })
  simulate(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: SimulateDto,
  ) {
    return this.routing.simulate(tenantId, projectId, dto.envelope);
  }
}
