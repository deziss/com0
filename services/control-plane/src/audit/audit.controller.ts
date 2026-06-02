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
    return this.prisma.$queryRawUnsafe(
      `SELECT * FROM audit_events
       WHERE tenant_id = $1::uuid
         AND ($2::text IS NULL OR action = $2)
         AND ($3::text IS NULL OR resource_type = $3)
         AND ($4::text IS NULL OR resource_id = $4)
         AND ($5::uuid IS NULL OR occurred_at < (SELECT occurred_at FROM audit_events WHERE id = $5))
       ORDER BY occurred_at DESC
       LIMIT $6::int`,
      tenantId,
      action ?? null,
      resourceType ?? null,
      resourceId ?? null,
      cursor ?? null,
      limit,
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
