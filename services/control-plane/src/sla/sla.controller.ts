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
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { SlaService } from './sla.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreatePolicyDto {
  @IsString() @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true })
  channels?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true })
  priorityLevels?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(40) @IsUUID(undefined, { each: true })
  contactSegments?: string[];
  @IsOptional() @IsInt() @Min(1) @Max(60 * 24 * 90) firstResponseMinutes?: number;
  @IsOptional() @IsInt() @Min(1) @Max(60 * 24 * 365) resolutionMinutes?: number;
  @IsOptional() @IsBoolean() businessHoursOnly?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(10_000) priority?: number;
}

@ApiTags('sla')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/sla')
export class SlaController {
  constructor(private readonly sla: SlaService) {}

  @Get('policies')
  @ApiOperation({ summary: 'List SLA policies in priority order — narrowest first.' })
  list(@Param('tenantId') tenantId: string, @Param('projectId') projectId: string) {
    return this.sla.listPolicies(tenantId, projectId);
  }

  @Post('policies')
  @Audit('sla.create_policy', { resourceType: 'SlaPolicy' })
  @ApiOperation({
    summary:
      'Create an SLA policy. Selectors (channels / priority levels / contact segments) narrow ' +
      'who it applies to; targets (first-response / resolution minutes) drive the breach math.',
  })
  create(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreatePolicyDto,
  ) {
    return this.sla.createPolicy({ tenantId, projectId, ...dto });
  }

  @Delete('policies/:id')
  @HttpCode(204)
  @Audit('sla.delete_policy', { resourceType: 'SlaPolicy' })
  async remove(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.sla.deletePolicy(tenantId, id);
  }

  @Get('breaches')
  @ApiOperation({
    summary:
      'Open SLA breaches — backed by the conversation_sla_breaches table. Closed breaches ' +
      'remain in the table for audit but are excluded from this listing.',
  })
  breaches(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('limit') limit?: string,
  ) {
    return this.sla.listOpenBreaches(tenantId, projectId, limit ? Number(limit) : 100);
  }

  @Get('conversations/:conversationId/status')
  @ApiOperation({
    summary:
      'Compute live SLA status for one conversation — which policy applies, elapsed minutes ' +
      'against each target, and whether a breach is in progress.',
  })
  status(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.sla.statusFor(tenantId, projectId, conversationId);
  }
}
