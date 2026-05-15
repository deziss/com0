import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsUUID } from 'class-validator';
import { AuditDiffService } from './diff.service.js';

class CompareDto {
  @IsUUID() eventAId!: string;
  @IsUUID() eventBId!: string;
}

@ApiTags('audit')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/audit/diff')
export class AuditDiffController {
  constructor(private readonly diff: AuditDiffService) {}

  @Get('history')
  @ApiOperation({
    summary:
      'Chronological change history for a single resource — each event with the inline diff ' +
      'between its before/after snapshots. Backs the dashboard\'s "git log" of edits view.',
  })
  history(
    @Param('tenantId') tenantId: string,
    @Query('resourceType') resourceType: string,
    @Query('resourceId') resourceId: string,
    @Query('limit') limit?: string,
  ) {
    return this.diff.historyFor({
      tenantId,
      resourceType,
      resourceId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('latest-snapshot')
  @ApiOperation({
    summary:
      'Most recent persisted snapshot for the resource — falls back to the latest audit ' +
      'event\'s after blob when no live row exists. Useful when chasing a deleted resource.',
  })
  latest(
    @Param('tenantId') tenantId: string,
    @Query('resourceType') resourceType: string,
    @Query('resourceId') resourceId: string,
  ) {
    return this.diff.latestSnapshot({ tenantId, resourceType, resourceId });
  }

  @Post('compare')
  @ApiOperation({
    summary:
      'Diff between two events on the same resource. Refuses cross-resource compares ' +
      'so an operator can\'t silently compare a template snapshot against a webhook one.',
  })
  compare(@Param('tenantId') tenantId: string, @Body() dto: CompareDto) {
    return this.diff.compare({
      tenantId,
      eventAId: dto.eventAId,
      eventBId: dto.eventBId,
    });
  }
}
