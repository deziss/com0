import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import {
  IsArray,
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { IvrFlowsService } from './ivr-flows.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateFlowDto {
  @IsString() @MaxLength(80) name!: string;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
  @IsOptional() @IsArray() tags?: string[];
}

class CreateDraftDto {
  @IsObject() definition!: Record<string, unknown>;
  @IsOptional() @IsArray() testCases?: unknown[];
  @IsOptional() @IsString() notes?: string;
}

class BindNumberDto {
  @IsString() senderId!: string;
}

class StartSessionDto {
  @IsString() callId!: string;
  @IsString() flowId!: string;
  @IsOptional() @IsString() fromNumber?: string;
  @IsOptional() @IsString() toNumber?: string;
}

class WalkDto {
  @IsOptional() @IsString() digits?: string;
  @IsOptional() @IsString() transcript?: string;
  @IsOptional() @IsString() completedNode?: string;
}

@ApiTags('ivr')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/ivr')
export class IvrFlowsController {
  constructor(private readonly ivr: IvrFlowsService) {}

  // ---------- Flow CRUD --------------------------------------------------

  @Get('flows')
  listFlows(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
  ) {
    return this.ivr.listFlows(tenantId, projectId);
  }

  @Get('flows/:id')
  getFlow(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.ivr.getFlow(tenantId, id);
  }

  @Post('flows')
  @Audit('ivr.flow.create', { resourceType: 'IvrFlow' })
  createFlow(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateFlowDto,
  ) {
    return this.ivr.createFlow(tenantId, projectId, dto);
  }

  @Delete('flows/:id')
  @HttpCode(204)
  @Audit('ivr.flow.delete', { resourceType: 'IvrFlow' })
  async deleteFlow(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    await this.ivr.deleteFlow(tenantId, id);
  }

  // ---------- Versions ---------------------------------------------------

  @Get('flows/:flowId/versions')
  listVersions(@Param('flowId') flowId: string) {
    return this.ivr.listVersions(flowId);
  }

  @Post('flows/:flowId/versions')
  @Audit('ivr.flow.draft', { resourceType: 'IvrFlowVersion' })
  @ApiOperation({ summary: 'Create a new DRAFT version of a flow.' })
  createDraft(@Param('flowId') flowId: string, @Body() dto: CreateDraftDto) {
    return this.ivr.createDraft(flowId, dto.definition, {
      notes: dto.notes,
      testCases: dto.testCases,
    });
  }

  @Post('flows/:flowId/versions/:versionId/publish')
  @Audit('ivr.flow.publish', { resourceType: 'IvrFlowVersion' })
  @ApiOperation({
    summary:
      'Publish a flow version. Archives the previously published version. ' +
      'In-flight calls keep running on their captured version.',
  })
  publishVersion(
    @Param('flowId') flowId: string,
    @Param('versionId') versionId: string,
  ) {
    return this.ivr.publishVersion(flowId, versionId);
  }

  // ---------- Number binding ---------------------------------------------

  @Post('flows/:flowId/numbers')
  @HttpCode(204)
  @Audit('ivr.flow.bind_number', { resourceType: 'IvrFlow' })
  async bindNumber(
    @Param('tenantId') tenantId: string,
    @Param('flowId') flowId: string,
    @Body() dto: BindNumberDto,
  ) {
    await this.ivr.bindNumber(dto.senderId, tenantId, flowId);
  }

  @Delete('numbers/:senderId/binding')
  @HttpCode(204)
  @Audit('ivr.flow.unbind_number', { resourceType: 'IvrFlow' })
  async unbindNumber(@Param('senderId') senderId: string) {
    await this.ivr.unbindNumber(senderId);
  }

  // ---------- Session orchestration (dispatcher-facing) -----------------

  @Post('sessions')
  @ApiOperation({
    summary:
      'Start a new IVR session for an inbound call. Called by the voice ' +
      'dispatcher after answering. Returns the start node so the dispatcher ' +
      'knows what verb to execute first.',
  })
  startSession(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: StartSessionDto,
  ) {
    return this.ivr.startSession({
      tenantId,
      projectId,
      flowId: dto.flowId,
      callId: dto.callId,
      fromNumber: dto.fromNumber,
      toNumber: dto.toNumber,
    });
  }

  @Post('sessions/:callId/walk')
  @ApiOperation({
    summary:
      'Advance an IVR session by one step. Voice dispatcher calls this ' +
      'after gathering user input; returns the next node descriptor.',
  })
  walk(@Param('callId') callId: string, @Body() dto: WalkDto) {
    return this.ivr.walk(callId, dto);
  }

  @Get('sessions/:callId')
  getSession(@Param('callId') callId: string) {
    return this.ivr.getSessionByCallId(callId);
  }
}
