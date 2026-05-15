import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { LineageService, type EntityKind } from './lineage.service.js';

@ApiTags('lineage')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/lineage')
export class LineageController {
  constructor(private readonly lineage: LineageService) {}

  @Get('where-used')
  @ApiOperation({
    summary:
      'List every workflow / bulk job / saved reply / routing rule / eval suite that ' +
      'references the given entity. Answers "is this safe to delete?" without an O(N) walk.',
  })
  whereUsed(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('kind') kind: EntityKind,
    @Query('id') entityId: string,
  ) {
    return this.lineage.whereUsed({ tenantId, projectId, kind, entityId });
  }
}
