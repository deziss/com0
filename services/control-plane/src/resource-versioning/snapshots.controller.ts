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
import { IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import {
  SnapshotsService,
  type ResourceType,
  type SnapshotReason,
} from './snapshots.service.js';
import { Audit } from '../audit/audit.interceptor.js';

class ManualSnapshotDto {
  @IsIn(['TEMPLATE', 'AGENT', 'WEBHOOK', 'ROUTING_RULE', 'SENDER', 'SAVED_REPLY'])
  resourceType!: ResourceType;
  @IsString() resourceId!: string;
  @IsObject() snapshot!: Record<string, unknown>;
  @IsIn(['MANUAL', 'PRE_EDIT', 'PRE_DELETE', 'SCHEDULED']) reason?: SnapshotReason;
  @IsOptional() @IsString() @MaxLength(280) notes?: string;
}

@ApiTags('resource-versioning')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/snapshots')
export class SnapshotsController {
  constructor(private readonly snapshots: SnapshotsService) {}

  @Get()
  @ApiOperation({
    summary:
      'List snapshots for a single resource — chronological, newest first. Backs the ' +
      '"version picker" drawer the dashboard surfaces on every editable resource.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Query('resourceType') resourceType: ResourceType,
    @Query('resourceId') resourceId: string,
    @Query('limit') limit?: string,
  ) {
    return this.snapshots.list({
      tenantId,
      resourceType,
      resourceId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get(':id')
  get(@Param('tenantId') tenantId: string, @Param('id') id: string) {
    return this.snapshots.get(tenantId, id);
  }

  @Post()
  @Audit('snapshot.manual', { resourceType: 'ResourceSnapshot' })
  @ApiOperation({
    summary:
      'Take a manual snapshot. Edit endpoints already snapshot automatically (`PRE_EDIT`); ' +
      'this is for "I\'m about to do something risky and want a known-good marker first".',
  })
  manual(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: ManualSnapshotDto,
  ) {
    const user = req.user as { id: string };
    return this.snapshots.snapshot({
      tenantId,
      projectId,
      resourceType: dto.resourceType,
      resourceId: dto.resourceId,
      snapshot: dto.snapshot,
      reason: dto.reason ?? 'MANUAL',
      actorId: user.id,
      notes: dto.notes,
    });
  }

  @Post(':id/rollback')
  @HttpCode(200)
  @Audit('snapshot.rollback', { resourceType: 'ResourceSnapshot' })
  @ApiOperation({
    summary:
      'Restore a resource from a snapshot. We snapshot the *current* state first (reason: ' +
      'PRE_ROLLBACK) so the rollback itself is revertable. Refused if the resource\'s ' +
      'schema has drifted since the snapshot — better to surface the issue than silently ' +
      'drop a column.',
  })
  rollback(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('id') snapshotId: string,
  ) {
    const user = req.user as { id: string };
    return this.snapshots.rollback({
      tenantId,
      projectId,
      snapshotId,
      actorId: user.id,
    });
  }
}
