import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { Prisma } from '@com0/prisma';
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
    return this.prisma.$queryRaw`
      SELECT id,
             occurred_at AS "occurredAt",
             actor_kind AS "actorKind",
             actor_email AS "actorEmail",
             actor_ip AS "actorIp",
             action,
             resource_type AS "resourceType",
             resource_id AS "resourceId",
             outcome,
             reason,
             diff_json AS "diffJson",
             prev_hash AS "prevHash",
             row_hash AS "rowHash"
      FROM audit_events
      WHERE tenant_id = ${tenantId}::uuid
        AND (${action ?? null}::text IS NULL OR action = ${action ?? null})
        AND (${resourceType ?? null}::text IS NULL OR resource_type = ${resourceType ?? null})
        AND (${resourceId ?? null}::text IS NULL OR resource_id = ${resourceId ?? null})
        AND (${cursor ?? null}::uuid IS NULL OR occurred_at < (SELECT occurred_at FROM audit_events WHERE id = ${cursor ?? null}::uuid))
      ORDER BY occurred_at DESC
      LIMIT ${limit}::int
    `;
  }

  @Get('verify')
  @ApiOperation({
    summary: 'Walk the hash chain. Returns ok or the id of the first row that breaks integrity.',
  })
  verify(@Param('tenantId') tenantId: string) {
    return this.audit.verifyChain(tenantId);
  }
}
