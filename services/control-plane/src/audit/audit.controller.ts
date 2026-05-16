import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../common/prisma.service.js';
import { AuditService } from './audit.service.js';

@ApiTags('audit')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/audit')
export class AuditController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Browse the audit log. Returns most recent first.' })
  list(
    @Param('tenantId') tenantId: string,
    @Query('action') action?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
    @Query('limit') limitRaw?: string,
    @Query('cursor') cursor?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw ?? 100), 1), 500);
    const params: unknown[] = [tenantId];
    const where: string[] = ['tenant_id = $1::uuid'];
    if (action)       { params.push(action);       where.push(`action = $${params.length}`); }
    if (resourceType) { params.push(resourceType); where.push(`resource_type = $${params.length}`); }
    if (resourceId)   { params.push(resourceId);   where.push(`resource_id = $${params.length}`); }
    let cursorClause = '';
    if (cursor) {
      params.push(cursor);
      cursorClause = ` AND occurred_at < (SELECT occurred_at FROM audit_events WHERE id = $${params.length}::uuid)`;
    }
    params.push(limit);
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM audit_events
       WHERE ${where.join(' AND ')}${cursorClause}
       ORDER BY occurred_at DESC
       LIMIT $${params.length}`,
      ...params,
    );
  }

  @Get('verify')
  @ApiOperation({
    summary: 'Walk the hash chain. Returns ok or the id of the first row that breaks integrity.',
  })
  verify(@Param('tenantId') tenantId: string) {
    return this.audit.verifyChain(tenantId);
  }
}
