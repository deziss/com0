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
import {
  IsArray,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import type { Request } from 'express';
import {
  SmartSegmentsService,
  type CompiledExpression,
  type SegmentState,
} from './smart-segments.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class CreateSegmentDto {
  @IsString() name!: string;
  @IsOptional() @IsString() description?: string;
  @IsString() nlPrompt!: string;
  @IsObject() compiled!: CompiledExpression;
  @IsOptional() @IsString() compilerModel?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(1) compilerConfidence?: number;
  @IsOptional() @IsString() refreshCron?: string;
}

class UpdateCompiledDto {
  @IsObject() compiled!: CompiledExpression;
  @IsOptional() @IsString() compilerModel?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(1) compilerConfidence?: number;
}

class StateDto {
  @IsIn(['DRAFT', 'ACTIVE', 'ARCHIVED']) state!: SegmentState;
}

class RefreshMembersDto {
  @IsArray() contactIds!: string[];
}

@ApiTags('smart-segments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/smart-segments')
export class SmartSegmentsController {
  constructor(private readonly segments: SmartSegmentsService) {}

  @Get()
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('state') state?: SegmentState,
  ) {
    return this.segments.list({ tenantId, projectId, state });
  }

  @Post()
  @Audit('smart_segment.create', { resourceType: 'SmartSegment' })
  @ApiOperation({
    summary:
      'Create a smart segment from an NL prompt + the compiled expression ' +
      'the AI plane produced. Drafts auto-promote to ACTIVE only when ' +
      'compiler_confidence ≥ 0.5; lower confidence requires human review.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CreateSegmentDto,
  ) {
    const user = req.user as { id: string };
    return this.segments.create({ tenantId, projectId, ...dto, createdBy: user.id });
  }

  @Post(':id/compiled')
  @Audit('smart_segment.update_compiled', { resourceType: 'SmartSegment' })
  updateCompiled(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateCompiledDto,
  ) {
    return this.segments.updateCompiled({ tenantId, id, ...dto });
  }

  @Post(':id/state')
  @Audit('smart_segment.state', { resourceType: 'SmartSegment' })
  state(
    @Param('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() dto: StateDto,
  ) {
    return this.segments.setState({ tenantId, id, state: dto.state });
  }

  @Post(':id/members')
  @ApiOperation({
    summary:
      'Atomic-swap refresh of members. Pass the new contact id list; the ' +
      'service stamps a fresh batch id, upserts the new set, and prunes the ' +
      'old batch in a single transaction.',
  })
  refresh(
    @Param('tenantId') tenantId: string,
    @Param('id') segmentId: string,
    @Body() dto: RefreshMembersDto,
  ) {
    return this.segments.refreshMembers({ tenantId, segmentId, contactIds: dto.contactIds });
  }

  @Get(':id/members')
  members(
    @Param('tenantId') tenantId: string,
    @Param('id') segmentId: string,
    @Query('limit') limit?: string,
  ) {
    return this.segments.members({
      tenantId,
      segmentId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':id/members/:contactId')
  isMember(
    @Param('tenantId') tenantId: string,
    @Param('id') segmentId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.segments.isMember({ tenantId, segmentId, contactId });
  }
}

void IsUUID;
